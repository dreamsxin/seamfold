# OSS filesystem seam

`OssWorkspaceStore` is the P0 storage candidate shared by the local sandbox and POSIX SSH designs. It publishes immutable content by appending checksummed, position-guarded records to the workspace journal. The OSS client is injected with `retryMax: 0`. Each write gets a fresh version, including a rewrite of identical bytes. Projection publication checks both the execution generation and the original versions of the affected paths. See the [P0 design](../../docs/specs/001-shared-execution-world/design.md).

## Verification

Use the P0 baseline Node.js version, 24.22.3.

```sh
npm --prefix providers/oss-fs test
```

The local contract tests use a memory transport and a fake OSS SDK client. For the [live experiment](../../docs/specs/001-shared-execution-world/tasks.md), install the locked SDK with `npm --prefix providers/oss-fs ci --legacy-peer-deps` and run `npm --prefix providers/oss-fs run test:oss` with the following inputs from an authorized test deployment:

- `SEAMFOLD_P0_OSS_ENDPOINT`, `SEAMFOLD_P0_OSS_REGION`, `SEAMFOLD_P0_OSS_BUCKET`, and `SEAMFOLD_P0_OSS_PREFIX` identify the dedicated, unversioned test bucket and reserved prefix.
- `SEAMFOLD_P0_OSS_ACCESS_KEY_ID`, `SEAMFOLD_P0_OSS_ACCESS_KEY_SECRET`, and `SEAMFOLD_P0_OSS_STS_TOKEN` are passed by the secret provider. The runner receives limited read/write access to its test prefix.

The live probe creates synthetic objects under a unique prefix and prints that prefix for approved cleanup. A simulator and a successful SDK call provide narrower evidence than the native DSH/gVisor acceptance matrix.

## Integration status

The candidate has file and journal size limits of 8 MiB and 4 MiB respectively. It checks publication by reading the authoritative record. An unresolved acknowledgement blocks writes and generation changes on that store instance. Durable tracking of unresolved operations across supervisor restarts, DSH `FileSystem` binding, execution projection, and gVisor deployment remain part of P0.
