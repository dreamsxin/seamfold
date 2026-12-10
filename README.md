# Seamfold

**Fold every seam into one execution world.**

Seamfold is a Kubernetes-native, multi-tenant runtime for [DSH](https://github.com/deepseek-ai)-compatible agents. It replaces DSH's local file system and local subprocess providers with an OSS-backed virtual file system and a remote sandboxed execution world — **without changing a single model-facing tool**.

`read` / `write` / `edit` / `bash` / PTY / LSP keep their native schema. The data and the process just live somewhere else.

> **Status: early development.** The architecture is stable; the providers are being built in the open. See [Roadmap](#roadmap).

---

## Why Seamfold

DSH is designed as a single-user agent runtime. Its Web UI is explicitly *not* an authenticated, multi-tenant platform. Running it for a team or a product means answering one question first:

> **Which unit owns the process, the workspace, the credentials, and the persistence root?**

The naive answer — "put everyone in one DSH process and hand out session ids" — is not a security boundary. DSH's own docs say one child per tenant is the safer default, and session ids do not isolate anything.

Seamfold answers this by making the **execution world** explicit:

- **`ctx.fs`** is a virtual file system backed by OSS. There is no per-user local directory to permission.
- **`ctx.subprocess`** is a remote sandbox. Commands, PTYs and language servers all spawn there.
- Both providers describe **the same execution world**: a path the model reads through `read` is a path `bash` can open.
- **MCP tools** are reached through a gateway, not wired directly into each runtime.
- **Tenant identity** is resolved at the ingress from OIDC and enforced *below* the agent — never passed as a tool parameter the model can manipulate.

Everything above the providers — the tools, the schemas, the prompts — stays untouched. That is the point of a seam.

---

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│  Ingress / Envoy Gateway                                        │
│  OIDC auth · TLS · tenant routing · WebSocket                   │
├─────────────────────────────────────────────────────────────────┤
│  Platform Control Plane (standalone service, NOT a DSH plugin)  │
│  tenants · seam routing · quotas · metering · MCP gateway ctrl  │
├─────────────────────────────────────────────────────────────────┤
│  DSH Runtime (one Pod per tenant)                               │
│    ctx.fs         → OSS provider          (this repo)           │
│    ctx.subprocess → Sandbox provider      (this repo)           │
│    ctx.shell      ← derived from subprocess, not replaced       │
│    ctx.terminals  ← derived                                     │
│    ctx.lsp        ← derived                                     │
│    MCP consumer   → via MCP gateway                             │
├─────────────────────────────────────────────────────────────────┤
│  Execution World (Sandbox Pod, RuntimeClass gVisor / Kata)      │
│  OSS workspace mounted or synced into the sandbox               │
├─────────────────────────────────────────────────────────────────┤
│  Data: OSS (files) · PostgreSQL (metadata/audit) · Redis (affinity) │
└─────────────────────────────────────────────────────────────────┘
```

### Seam matrix

| Seam | Consumer (model-facing) | Provider in Seamfold | How it is replaced |
|---|---|---|---|
| `ctx.fs` | `read`, `write`, `edit`, `read_image`, `glob`, `grep` | **OSS provider** | `ctx.plugin(OssFileSystem)` replaces `dsh-fs-local` |
| `ctx.subprocess` | `bash-local`, PTY, LSP, ACP | **Sandbox provider** | `ctx.plugin(SandboxSubprocess)` replaces `dsh-subprocess-local` |
| `ctx.shell` | `bash`, `pwsh` | *not replaced* | Derived — process spawns in the sandbox |
| `ctx.terminals` | terminal tools | *derived* | Sessions created in the sandbox |
| `ctx.lsp` | LSP tools | *derived* | Language servers start in the sandbox |
| `ctx.llm` | agent loop, compaction | **AI Gateway** | Tenant-scoped derived keys; master key never in the runtime |
| MCP tools | MCP consumer | **MCP Gateway** | Tenant routing, tool ACL, credential injection at the gateway |
| `ctx.codeRuntime` | code interpreter (if used) | optional `container` backend | Separate seam from `bash`; evaluate per tool |

Replacing `ctx.subprocess` rather than `ctx.shell` is deliberate: it is the seam that bash, PTY, LSP and ACP all consume, so **one replacement migrates all of them**.

---

## Core providers

### OSS `ctx.fs`

Implements the full `ctx.fs` contract over object storage:

- `targetKey` is an opaque identity (`oss://bucket/key@etag`); `displayPath` is the model-visible virtual path.
- `FsVersion` is ETag plus a content `sha256` extended attribute, so version tokens survive multipart uploads.
- `writeText` / `editText` use **conditional writes** (`If-None-Match: *`, `If-Match: <etag>`) as the atomic guard. `editText` validates the version *before* literal matching, so stale edits report `FS_STALE_VERSION`, not `FS_EDIT_NOT_FOUND`.
- `processPath` returns a sandbox-reachable path (see [Execution world consistency](#execution-world-consistency)); it does not fabricate a local path.

> **Note:** `listDir` is a prefix listing — object storage has no directories. `glob` / `grep` behavior on virtual backends is a tested boundary, not an assumption.

### Sandbox `ctx.subprocess`

Follows the remote-subprocess contract validated by DSH's own E2B provider:

- **The synchronous seam never blocks on network I/O.** `spawn` returns a handle immediately; the real pid is published asynchronously. The wrapper's private state file is the authority for exit codes and validity.
- **Environment scrubbing.** Commands run under a clean environment; `DSH_*` and credential-shaped variables (`*KEY*`, `*SECRET*`, `*TOKEN*`) are stripped. Only entries the agent explicitly requests reach the sandbox.
- **Single termination ladder.** Polite exit request → grace period → forced kill.

The sandbox runtime uses a `RuntimeClass` — **gVisor by default**, Kata when full kernel semantics are required. Standard containers share the host kernel and are not a sufficient boundary for agent-generated code.

### Execution world consistency

A path the model reads through `ctx.fs` must be a path `bash` can open. Seamfold takes the **mounted workspace** strategy:

- The sandbox mounts the tenant's OSS prefix (CSI, s3fs, or an init-container sync).
- `ctx.fs.processPath` returns the sandbox-local mount path.
- `read` / `write` / `edit` and `bash` see the same files.

The alternative — a purely virtual `ctx.fs` that rejects `processPath` — is simpler but splits the execution world: `bash` would see an empty workspace. Seamfold chooses consistency.

---

## Multi-tenancy

- **Isolation unit:** one DSH Runtime Pod + one Sandbox Pod per tenant. Not per session.
- **Auth:** OIDC terminates at the ingress. The DSH runtime never faces the public internet.
- **No tenant parameters in tool schemas.** Tenant scope is bound to the verified credential and enforced below the agent. This is a structural defense, not a validation rule — models can be steered by tool-output injection to pass the "correct" tenant id.
- **MCP execution and listing share one ownership check.** The MCPHub CVE (cross-tenant tool invocation through a missing ownership check on the execution API) is the cautionary tale.

---

## Features

- ✅ Native `read` / `write` / `edit` / `bash` — zero changes to model-facing tools
- ✅ OSS-backed virtual file system with conditional-write concurrency control
- ✅ Remote sandboxed subprocess; PTY and LSP migrate automatically
- ✅ One Pod per tenant; OIDC at the edge; no public DSH endpoint
- ✅ MCP gateway for tenant routing, tool ACL and credential injection
- ✅ gVisor / Kata `RuntimeClass` for the execution world
- 🚧 MCP gateway with sticky sessions and per-tenant rate limits
- 🚧 AI Gateway with derived keys and budget enforcement
- 🚧 Sandbox warm pool with auto-pause/resume

---

## Roadmap

| Phase | Deliverable | Exit criterion |
|---|---|---|
| **P0** | OSS `ctx.fs` + gVisor sandbox `ctx.subprocess`; `read`/`write`/`edit`/`bash` on the remote world | Model is unaware; `bash` sees the same workspace as `read` |
| **P1** | OIDC ingress + per-tenant runtime + per-tenant sandbox + minimal MCP routing | Cross-tenant access denied; no tenant params in schemas |
| **P2** | MCP gateway tool ACL + credential injection + session affinity | Tenants see only authorized tools; credentials never enter the runtime |
| **P3** | AI Gateway derived keys + budget; sandbox warm pool + auto-pause | Usage attributable per tenant; idle sandboxes cost nothing |
| **P4** | Control-plane HA + sandbox operator upgrade/pause/resume + audit | Control-plane failure does not block live sessions |

P0 is the foundation. Do not skip it for P3 — if the execution-world path semantics are wrong, tenant routing and the MCP gateway amplify the problem instead of solving it.

---

## Getting started

> Provider implementations are landing under `providers/`. The instructions below describe the target layout.

```bash
git clone https://github.com/seamfold/seamfold.git
cd seamfold

# Deploy the platform control plane
kubectl apply -k deploy/control-plane

# Deploy a tenant (creates DSH runtime + sandbox + OSS binding)
seamfold tenant create --name acme --oidc-issuer https://dex.example.com
```

DSH plugin wiring:

```ts
// runtime bootstrap
ctx.plugin(OssFileSystem, { bucket: "tenant-acme", prefix: "workspace/" })
ctx.plugin(SandboxSubprocess, { runtimeClass: "gvisor", workspaceMount: "/workspace" })
```

See [`docs/`](docs/) for the full provider contracts and deployment reference.

---

## Relationship to DSH

Seamfold is an **independent, DSH-compatible project**. It is not affiliated with or endorsed by DeepSeek. It consumes DSH's public seam contracts (`ctx.fs`, `ctx.subprocess`, and the service definitions around them) and ships providers that implement them. DSH is a developer preview; its interfaces may change. Pin versions and review the provider contracts before production use.

DSH's local file system and local subprocess providers are the reference implementations Seamfold replaces. The model-facing tools are DSH's, unchanged.

---

## Contributing

- Open an issue before a large PR — provider contracts are still stabilizing.
- Provider code lives under `providers/`; each provider ships with contract tests.
- Security-sensitive changes (env scrubbing, path resolution, tenant routing) require a second reviewer.

---

## License

Apache-2.0. See [LICENSE](LICENSE).
