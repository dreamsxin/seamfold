/** Fail-closed preflight for the P0 append-only journal's bucket prerequisite. */
export function assertAppendJournalBucketVersioning(configuration) {
  if (typeof configuration !== 'object' || configuration === null || !('versionStatus' in configuration)) {
    throw new Error('cannot verify OSS bucket versioning status')
  }
  const { versionStatus } = configuration
  if (versionStatus !== undefined && versionStatus !== null) {
    throw new Error('P0 OSS tests require a dedicated bucket with versioning never enabled')
  }
}
