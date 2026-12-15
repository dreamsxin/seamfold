# Seamfold

Seamfold is a planned Kubernetes-native runtime for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness). It pairs an object-storage-backed filesystem with a sandboxed subprocess provider so DSH file tools and commands can work on the same tenant workspace while retaining their existing tool names and argument schemas.

**Status: P0 deployment design approved; implementation and target-environment verification pending.** The [approved candidate plan](docs/specs/001-shared-execution-world/plan.md) has produced OSS storage and gVisor execution Provider candidates. See the [verification report](docs/specs/001-shared-execution-world/verify-report.md) for live evidence and the [approved deployment design](docs/specs/001-shared-execution-world/production-design.md) for the proposed rollout. The deployment implementation and final verification remain pending. Start with the [P0 product requirements](docs/specs/001-shared-execution-world/prd.md) or the [DSH compatibility notes](docs/reference/dsh-compatibility.md). The [SaaS architecture draft](docs/design/backend/saas-architecture.md) covers tenant and user data isolation, Skill and plugin storage, and independent scaling for DSH core and POSIX SSH execution Pods. A separate [runtime observability and Agent trace proposal](docs/design/backend/runtime-observability-tracing.md) outlines online traces, replay, regression evaluation, and rollout stop-loss gates; it is not an implementation approval. The [DSH runtime and recovery design](docs/design/backend/agent-orchestration.md) describes native sessions, approvals, and optional DSH workflows.

## Why Seamfold

An agent often reads a file, edits it, then runs a command to verify the change. If the file tools and the shell see different copies, the command can verify stale content. Seamfold's first milestone is a shared execution workspace. A file written or edited by a DSH file tool must be visible to the next sandbox command, and a file created by that command must be visible to the next `read`.

## Target architecture

Seamfold applies DSH capability seams throughout the runtime and SaaS platform. Each capability has a Service Definition, a Service Provider, and a Consumer. DSH profiles compose the runtime providers. Versioned platform APIs connect tenant authorization, storage, artifact management, and resource allocation to their consumers. See the [capability seam design](docs/design/backend/capability-seams.md).

| Component | Responsibility |
| --- | --- |
| DSH core | Own the agent loop, sessions, tool calls, Skills, and approvals. Seamfold manages tenant authorization, storage, and capacity around the native runtime. |
| DSH `ctx.fs` | Resolve stable file identities and expose workspace operations over object storage. Return a canonical path that a process in the paired execution environment can open. |
| DSH `ctx.subprocess` | Resolve executables and start managed processes in the same workspace namespace. An ordinary `spawn` returns a handle synchronously. Process start and completion can settle asynchronously. |
| Execution sandbox | Run commands under a sandboxed Kubernetes `RuntimeClass`. P0 targets gVisor. The workspace integration must define visibility in both directions and preserve guarded file mutations. Kata is a later option for workloads that need different kernel semantics. |
| Ingress and control plane | In later phases, verify OIDC at ingress and bind each tenant to a DSH runtime, sandbox and storage scope. The control plane runs as a separate service. |
| MCP gateway | In later phases, route tool listing and invocation through the same tenant authorization boundary. |

`targetKey` is an opaque, stable file identity. `FsVersion` is the separate, opaque freshness token used by guarded mutations. The storage API, atomic publication mechanism and workspace mount or synchronization strategy are design decisions. P0 must demonstrate the shared-workspace behavior even when the file tools and sandbox use different storage access paths.

DSH also has a separate sandbox policy seam and can route individual calls to selected execution environments. The compatibility notes describe which paths the P0 composition must verify. PTY, LSP and ACP compatibility require separate verification.

## Roadmap

The [implementation plan draft](docs/design/implementation-plan.md) describes delivery gates, dependencies, and verification for each phase. The [implementation readiness review](docs/design/implementation-readiness-review.md) records the remaining deployment gates and evidence.

Continuous production Agent observability is a separate proposal: the [runtime observability and Agent trace design](docs/design/backend/runtime-observability-tracing.md) outlines linked execution traces, privacy controls, authorized replay, offline regression, and canary stop-loss. It requires its own SDD approvals before implementation.

| Phase | Scope | Exit criterion |
| --- | --- | --- |
| P0 | OSS filesystem and gVisor subprocess provider for one preconfigured tenant workspace | `bash` can read files created by `write` or changed by `edit`. `read` can open files created by `bash`. A guarded stale edit preserves the current file. Tool schemas remain compatible. |
| P1 | OIDC ingress, tenant-isolated SaaS data and extensions, autoscaling DSH core and POSIX SSH execution Pods, basic MCP routing, and separate team and platform consoles | Authorization enforces tenant and workspace membership. The two pools scale independently, and sessions and workspace files survive planned Pod replacement. |
| P2 | MCP authorization, credential injection, session affinity, and Skill and plugin release governance | MCP listing and invocation enforce the same authorization. Gateway-managed credentials stay out of DSH. Skill and plugin releases follow tenant authorization and version policy. |
| P3 | AI gateway with tenant-scoped keys and budgets, plus sandbox warm pool and pause/resume | Usage is attributable per tenant. Paused sandboxes release active compute capacity. |
| P4 | Control-plane availability, sandbox upgrades and lifecycle, and audit | Running sessions survive a control-plane outage within the documented failure bounds. |

## Contributing

Read the [repository guidelines](AGENTS.md) for the Spec-Driven Development workflow, release and migration rules, and provider contract checks. The [project layout](docs/design/project-layout.md) maps code, deployments, tests, and documentation to their planned directories. Open an issue before a large pull request. Security-sensitive changes require a second reviewer.

Seamfold is an independent project. The compatibility notes identify the upstream DSH revision used for this analysis. Compatibility will be established through Seamfold's own contract and integration tests.

## License

Apache-2.0. See [LICENSE](LICENSE).
