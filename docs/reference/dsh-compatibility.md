# DSH 兼容性参考

分析基线为本地 `D:\work\deepseek-harness` 的 Git 提交 [`da0d9842537f4ce472691d53ad9467eaa5a0b0a8`][baseline]。该提交的 `@deepseek-ai/dsh-fs` 与 `@deepseek-ai/dsh-subprocess` 均为 `0.2.3-alpha.4`。本页记录对该提交中源码、配置及测试的静态核对结果。Seamfold 支持的 DSH 版本和组合须由后续集成验证确认。

## Provider 装配与调用路径

| 上游路径 | 对 Seamfold 的影响 |
| --- | --- |
| 基础组合在 Cordis 配置中挂载 `dsh-fs-sandbox`、`dsh-subprocess-local` 和 `dsh-sandbox-local`，由 shell executor 消费 subprocess 与 sandbox 能力。 | 规划 P0 组合时，核对 `fs`、`subprocess`、`sandbox` 及 shell executor 的实际绑定，避免同一服务重复注册或调用仍走宿主机。 |
| `dsh-tool-fs` 的默认文件操作使用 `ctx.fs`。绑定非本地执行环境的调用通过 `ctx.environments` 使用该环境的文件能力，`bash` 则通过该环境的 runner 执行。 | P0 使用预先绑定的默认执行环境。验收须证明同一会话中 `read`、`write`、`edit`、`bash` 的实际路由。其他命名执行环境须独立验证。 |
| `ctx.sandbox` 与 `ctx.sandboxPolicy` 表达每次调用的文件影响策略，受约束的调用无法执行策略时应失败。 | Kubernetes 沙箱提供租户执行边界，运行时还须核对 DSH 的每次调用策略。文件写入和进程启动均需要对应的强制执行路径。 |

上游源码：[基础组合][bundle] · [文件工具环境选择][fs-selection]及其[测试][fs-selection-tests] · [Bash 环境选择][bash-selection]及其[测试][bash-selection-tests] · [沙箱子系统][sandbox]。

## 文件系统契约

| 方法组 | 上游契约与 P0 核对项 |
| --- | --- |
| 目标解析 | `resolve`、`processPath`、`fileUrl`、`contains`。同一文件及其别名使用稳定的 `targetKey`。`FsVersion` 独立表达文件新鲜度，选定存储后端后再确认为它提供保护的版本机制。`processPath` 同步返回执行环境中的规范绝对路径，`fileUrl` 由执行平台编码。 |
| 元数据与读取 | `stat`、`lstat`、`readText`、`streamText`、`readBytes`、`readByteRange`、`listDir`。核对不存在、最终路径分量的符号链接处理、稳定目录顺序、UTF-8 与字节读取边界，以及取消行为。 |
| 变更 | `writeText`、`editText`、`patchText`、`deleteFile`、`moveFile`。按接口的守卫和错误合同验证单文件原子发布。`moveFile` 允许报告目标已发布但源文件仍保留的结果。 |
| 基类默认能力 | `watch` 和 `writeBytes` 默认拒绝，`processPathFromHostPath` 默认返回 `undefined`，`sandboxMode` 默认无值。部署需要这些能力时须明确实现并验证。 |

`writeText` 支持 `createIfAbsent` 与 `replaceIfVersion`。`editText` 在收到版本守卫时先校验版本，再匹配文本，陈旧版本返回 `FS_STALE_VERSION`。省略守卫时，基础契约允许直接写入或编辑当前内容。上游基础组合默认禁用 `dsh-fs-observation-policy`。Seamfold 的 P0 规格须明确模型侧验收如何产生真实守卫，并验证 Bash 写入可见后，旧版本守卫会拒绝覆盖。对象存储 API、缓存刷新、写回时机和原子发布方式留给设计阶段，以双向可见和并发用例验证。

上游源码：[文件系统接口][fs] · [目标、版本及守卫类型][fs-types] · [文件系统与观察策略文档][fs-doc] · [本地 Provider 用例][fs-tests] · [观察策略用例][fs-policy-tests] · [工具层错误码和守卫用例][fs-tool-tests]。

## 子进程契约

| 方法组 | 上游契约与 P0 核对项 |
| --- | --- |
| `resolveExecutable` | 在远程执行环境查找可执行文件，区分不存在和 Provider 失败。使用与文件路径、进程 `cwd` 一致的命名空间。 |
| `spawn` | 同步返回 `SubprocessHandle`，远程启动可异步完成。按请求处理 stdin、stdout、stderr 和收集模式，单独验证所需的可选双向 `control` 通道。普通句柄接口没有 PID 字段。 |
| `done`、`terminate`、`waitForExit` | `done` 提供命令退出事实或拒绝启动和 Provider 错误。`terminate` 发起受管进程范围的清理，`waitForExit` 单独确认该范围清空。失联时明确报告未确认结果，避免重放可能已执行的命令或声称清理成功。 |
| `terminalEnvironment`、`spawnTerminal` | 终端环境查询和真实 PTY 分配均为异步。PTY 的尺寸、信号和会话生命周期需要独立验证，P0 的 `bash` 验收只能证明普通命令路径。 |

上游 `scrubbedParentEnv` 对环境变量名执行大小写无关的过滤，移除 `DSH_*` 和包含 `KEY`、`PASSWORD`、`SECRET`、`TOKEN` 的变量。上游将调用者显式提供的 `env` 合并在环境清洗之后。Seamfold 须遵守自己的更严格边界，仅透传获准且通过清洗的条目，防止显式覆盖把受保护变量带回租户沙箱。

上游源码：[子进程接口与环境清洗][subprocess] · [spawn 和终端类型][subprocess-types] · [子进程文档][subprocess-doc] · [远程进程行为用例][ssh-process-tests] · [远程终端行为用例][ssh-terminal-tests]。

## 远程参考与多租户边界

- 该提交已移除 E2B Provider。上游的 POSIX SSH 组合使用 `dsh-fs-ssh`、`dsh-subprocess-ssh` 与 `dsh-sandbox-ssh`，可作为共享路径、流、取消和失败语义的参考。Seamfold 的 Kubernetes 与 OSS 组合仍需自己的验证证据。 [E2B 移除记录][e2b] · [POSIX SSH 架构记录][ssh-decision]
- DSH Web 默认监听回环地址，并通过 Connection 机制执行来源检查和路由认证。Seamfold 的 OIDC 入口、租户到运行时与存储范围的绑定、跨租户授权以及 MCP 网关均属于自己的产品边界。P0 使用预先绑定的工作区验证执行一致性，跨租户访问拒绝纳入 P1。 [Web Server 文档][web]

## P0 设计待确认事项

1. 确定并记录要锁定的 DSH 版本和 Cordis 组合。集成用例需对照约定的 DSH 配置检查工具名称与参数 schema，并记录实际 Provider 选路和生效的调用策略。`sandboxMode` 等能力会影响上游工具暴露的字段。
2. 定义 `write`/`edit` 成功和命令返回后，对端下一次调用看到变更的条件。验证两条写入路径、外部变更导致的版本冲突、原子发布、存储失败和不确定结果。
3. 按锁定版本填写能力与测试清单。把普通命令的同步句柄、流、退出、取消和清理验证，与后续 PTY、LSP、ACP 验证分开。

产品范围和退出条件见 [P0 产品意图](../specs/001-shared-execution-world/intent.md)。会话租约、Skill 和插件的租户存储、POSIX SSH Pod 的分配和扩缩容见 [SaaS 整体设计草案](../design/backend/saas-architecture.md)。

[baseline]: https://github.com/deepseek-ai/deepseek-harness/commit/da0d9842537f4ce472691d53ad9467eaa5a0b0a8
[bundle]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/bundle/base/cordis.patch.yml
[fs-selection]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/fs/tool-fs/src/environment.ts
[bash-selection]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/shell/tool-bash/src/environment.ts
[fs-selection-tests]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/fs/tool-fs/tests/environment.spec.ts
[bash-selection-tests]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/shell/tool-bash/tests/environment.spec.ts
[sandbox]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/subsystems/sandbox.md
[fs]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/fs/fs/src/index.ts
[fs-types]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/fs/fs/src/types.ts
[fs-doc]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/subsystems/filesystem.md
[fs-tests]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/fs/fs-local/tests/filesystem.spec.ts
[fs-policy-tests]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/fs/fs-observation-policy/tests/policy.spec.ts
[fs-tool-tests]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/fs/tool-fs/tests/integration.spec.ts
[subprocess]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/subprocess/subprocess/src/index.ts
[subprocess-types]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/subprocess/subprocess/src/types.ts
[subprocess-doc]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/subsystems/subprocess.md
[ssh-process-tests]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/ssh/subprocess-ssh/tests/process-behavior.spec.ts
[ssh-terminal-tests]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/ssh/subprocess-ssh/tests/terminal-behavior.spec.ts
[e2b]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/.agents/notes/implemented/simplification/2026-09-11-remove-e2b-providers.md
[ssh-decision]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/.agents/notes/implemented/architecture/2026-09-11-posix-ssh-runtime.md
[web]: https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/subsystems/web-server.md
