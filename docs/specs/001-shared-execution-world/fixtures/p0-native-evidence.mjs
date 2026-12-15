import { createHash } from 'node:crypto'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

/** Retain only evidence from the fixed synthetic tool cases. */
export function createNativeEvidence(metadata) {
  const calls = []
  const files = []
  return {
    recordCall(id, tool, result) {
      calls.push({
        utc: new Date().toISOString(), id, tool, isError: Boolean(result.isError),
        errorCode: result.error?.info?.code,
        exitCode: tool === 'bash' ? result.value?.exitCode : undefined,
      })
    },
    file(stage, path, object) {
      files.push({ stage, path, version: object.version, sha256: sha256(object.body) })
    },
    report(schema, mapping, executions, disconnect) {
      console.log(`P0 native evidence: ${JSON.stringify({
        ...metadata, schemaSha256: sha256(schema), mapping, executions, disconnect, calls, files,
      })}`)
    },
  }
}
