# OSS filesystem seam

This package contains the storage-side building blocks for the P0 `ctx.fs` Provider.

## Contract boundary

`VersionedObjectStore` is the narrow adapter seam for an OSS-compatible object store. It requires:

- opaque object versions;
- conditional create and replace;
- conditional delete;
- deterministic prefix listing;
- copy-on-read/write buffers.

`InMemoryVersionedObjectStore` is a reference implementation for contract tests only. It is not a production storage backend.

`workspaceObjectKey()` rejects NUL bytes and paths that escape the tenant workspace prefix. A production adapter must preserve the same key and conditional-write semantics using the selected OSS service's native precondition mechanism.

## P0 integration boundary

This package does **not** yet claim the full P0 acceptance. A DSH `FileSystem` adapter still has to bind this seam to the native `ctx.fs` contract and an execution projection that makes `processPath()` genuinely reachable by the selected `ctx.subprocess` Provider. Returning a fabricated local path is forbidden. Until that adapter and the target gVisor/OSS end-to-end tests exist, `REQ-001` through `REQ-006` remain unverified.

The adapter must also preserve `FS_STALE_VERSION`, atomic publication, cancellation, workspace containment and tenant-derived authorization. The test suite in `tests/object-store.spec.ts` covers storage-side conditional-write behavior and is not a substitute for native DSH tool tests.
