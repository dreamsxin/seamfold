# OSS filesystem seam

`OssWorkspaceStore` is the P0 storage candidate shared by the local sandbox and POSIX SSH designs. It publishes immutable content by appending checksummed, position-guarded records to the workspace journal. The OSS client is injected with `retryMax: 0`. Each write gets a fresh version, including a rewrite of identical bytes. Projection publication checks both the execution generation and the original versions of the affected paths. `readProjection` loads a bounded file set at one confirmed journal revision. Before permitting launch, the execution supervisor must recheck that revision with `assertProjectionCurrent` as part of its execution gate. See the [P0 design](../../docs/specs/001-shared-execution-world/design.md).

## Verification

Use the P0 baseline Node.js version, 24.22.3.

```sh
npm --prefix providers/oss-fs test
```

This suite covers the bucket-versioning preflight, storage semantics, and execution supervision. The [P0 offline contracts workflow](../../.github/workflows/p0-contracts.yml) runs it on pull requests and pushes to `main` and `codex/**`. It requires no package installation, OSS credentials, or Kubernetes access. The workflow does not run live OSS or deployed DSH acceptance.

The local contract tests use a memory transport and a fake OSS SDK client. For the [live experiment](../../docs/specs/001-shared-execution-world/tasks.md), install the locked SDK with `npm --prefix providers/oss-fs ci --legacy-peer-deps` and run `npm --prefix providers/oss-fs run test:oss` with the following inputs from an authorized test deployment:

- `SEAMFOLD_P0_OSS_ENDPOINT`, `SEAMFOLD_P0_OSS_REGION`, `SEAMFOLD_P0_OSS_BUCKET`, and `SEAMFOLD_P0_OSS_PREFIX` identify the approved unversioned bucket and reserved test prefix. For Hangzhou, set the endpoint to `https://oss-cn-hangzhou.aliyuncs.com` and the region to `oss-cn-hangzhou`. The SDK prepends the separately configured bucket name.
- `SEAMFOLD_P0_OSS_ACCESS_KEY_ID`, `SEAMFOLD_P0_OSS_ACCESS_KEY_SECRET`, and `SEAMFOLD_P0_OSS_STS_TOKEN` must come from the approved local secret provider. Do not place them in files, command arguments, or logs. Use an identity with only the required test-bucket object operations and `GetBucketVersioning`; do not grant delete, policy, or bucket-configuration mutation access to the test identity.

The STS role needs these grants on the approved bucket and reserved prefix. Replace the placeholders with the bucket owner's account ID and test resource names.

| RAM action | Resource | Probe API |
| --- | --- | --- |
| `oss:GetBucketVersioning` | `acs:oss:*:<account-id>:<bucket>` | `GetBucketVersioning` |
| `oss:GetObject` | `acs:oss:*:<account-id>:<bucket>/<prefix>/*` | `GetObject`, `HeadObject` |
| `oss:PutObject` | `acs:oss:*:<account-id>:<bucket>/<prefix>/*` | `PutObject`, `AppendObject` |

See the [OSS RAM permission reference](https://www.alibabacloud.com/help/en/ram/api-object-storage-service) and [AppendObject permissions](https://www.alibabacloud.com/help/en/oss/developer-reference/appendobject).

Before writing test objects, `test:oss` calls OSS `GetBucketVersioning` and refuses both `Enabled` and `Suspended`; a missing versioning status is required for the P0 AppendObject journal contract. The test does not attempt to change the bucket configuration. Use a dedicated, unversioned test bucket by default. For the approved Hangzhou run use `SEAMFOLD_P0_OSS_BUCKET=libro` and `SEAMFOLD_P0_OSS_PREFIX=dsh`. Grant the test role object access only under `libro/dsh/*`. The live probe creates synthetic objects under a unique run prefix and prints it for cleanup by a separate identity. Confirm the execution run has ended and verify the exact run prefix from the probe output before granting cleanup access. Remove only the objects created by that run. The test identity has no delete permission. The live OSS probe exercises OSS object APIs only and is narrower evidence than the native DSH/gVisor acceptance matrix.

Save the `P0 live OSS run prefix:` and `P0 OSS request:` lines as restricted acceptance evidence. Each request record identifies the candidate, run prefix, request sequence, operation, timestamp, object-key digest, append position when applicable, and available OSS status, error code and request ID. The `ok` field describes the SDK call. Use the probe assertions and journal readback to determine whether a commit succeeded.

## Obtain a scoped STS session

When the secret provider injects a RAM source key instead of an STS session, set `SEAMFOLD_P0_OSS_ROLE_ARN` to the approved role in the bucket owner's account. The source RAM identity needs `sts:AssumeRole` for that role, and the role must trust the caller. Inject `ALIBABA_CLOUD_ACCESS_KEY_ID` and `ALIBABA_CLOUD_ACCESS_KEY_SECRET` into the launcher process through the secret provider. Keep the endpoint, region, bucket and prefix settings above. From the Seamfold checkout in WSL, run:

```bash
node providers/oss-fs/tests/with-p0-oss-sts.mjs -- node --test providers/oss-fs/tests/oss-live.test.mjs
```

The launcher requests a one-hour session bounded by the RAM grants above and passes the resulting `SEAMFOLD_P0_OSS_*` credentials to the child process. The child receives the temporary session without the source key. Use the same launcher with the native test command from the isolated DSH checkout and the absolute launcher path. See the [STS AssumeRole API](https://www.alibabacloud.com/help/en/ram/developer-reference/api-sts-2015-04-01-assumerole).

### Check a role and temporary session without object access

With the source key injected into the environment, set the RAM role ARN, bucket name, public HTTPS regional endpoint and region using the variables above. The check accepts `cn-hangzhou` or `oss-cn-hangzhou`. Run:

```sh
node providers/oss-fs/tests/with-p0-oss-sts.mjs --check
```

The check requests a 15-minute STS session with only `oss:GetBucketVersioning` on the selected bucket, then calls that API with the returned temporary credentials. It succeeds only when both calls succeed. It reports expiry and failure diagnostics without emitting the temporary credentials. An OSS denial after `STS AssumeRole OK` indicates the session was issued but cannot perform the bucket metadata read. No object prefix is required for this check.

## Native acceptance with Alibaba OSS

After the storage API probe passes, the existing native DSH/gVisor suites can use the same approved OSS configuration. Follow the [native OSS run instructions](../../docs/specs/001-shared-execution-world/verify-report.md#原生端到端-oss-验收入口). Candidate B keeps the OSS SDK and credentials in the test runner. The helper uses the scoped loopback object bridge.

## DSH contract tests

Use the independent DSH checkout and build described in the [verification report](../../docs/specs/001-shared-execution-world/verify-report.md#linux-基线复现). From that checkout, set `SEAMFOLD_REPO` to this repository and run:

```sh
fixture=packages/fs/tool-fs/tests/seamfold-oss-fs
mkdir -p "$fixture/src" "$fixture/tests"
cp "$SEAMFOLD_REPO"/providers/oss-fs/src/*.ts "$fixture/src/"
cp "$SEAMFOLD_REPO"/providers/oss-fs/tests/*.ts "$fixture/tests/"
cp "$SEAMFOLD_REPO"/docs/specs/001-shared-execution-world/fixtures/seamfold-p0-tool-schemas.json "$fixture/tests/"
pnpm exec vitest run --maxWorkers=2 \
  "$fixture/tests/object-store.spec.ts" "$fixture/tests/native-tools.spec.ts" \
  "$fixture/tests/projected-dsh-tools.spec.ts"
```

`@seamfold/provider-oss-fs/dsh-filesystem` registers the DSH `ctx.fs` service. Its injected `objectStore` and `workspaceExecution` services must be supplied by trusted deployment code. Filesystem targets use a workspace-scoped key. The execution binding must supply the expected absolute path before a mutation can proceed.

`@seamfold/provider-oss-fs/dsh-projected-execution` supplies the candidate Bash sandbox and subprocess pair. Create one pair for each trusted DSH scope and mount both providers together. The pair needs a ready execution generation, the same path binding as the filesystem and a runtime driver verified against the candidate isolation policy. Its foreground Bash profile uses collected output and ignores or supplies batch stdin.

## Integration status

The candidate has file and journal size limits of 8 MiB and 4 MiB respectively. It checks publication by reading the authoritative record. An unresolved publication leaves an authoritative reservation that blocks writes and generation changes across store instances. A trusted supervisor can append a cancellation after checking the old execution has quiesced. The projection change calculator validates that the pre-launch capture matches OSS and derives version-guarded effects from trusted node observations. It relies on the execution supervisor for mount identity, observation completeness, and confirmed process cleanup. The candidate supervisor uses an authoritative execution claim, held until the runtime confirms quiescence and the store settles observed effects. Claim and release records use journal format 3, so the candidate rollout requires an isolated test prefix. The target profile, trusted runtime driver, and real OSS validation remain part of P0.
