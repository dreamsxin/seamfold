import { createHash, randomUUID } from 'node:crypto'
import OSS from 'ali-oss'
import { AliOssWorkspaceObjects, AppendPositionConflict } from '../src/workspace-objects.ts'
import { assertAppendJournalBucketVersioning } from '../src/append-journal-preflight.mjs'

const validRequestId = value => typeof value === 'string' && /^[a-f0-9]{24,32}$/i.test(value) ? value : undefined
const validStatus = value => Number.isInteger(value) ? value : undefined

// SDK errors can contain raw XML or request details. Preserve conflict
// codes while recording only allowlisted response metadata and key digests.
function createScopedOssRequest(candidate, workspace) {
  let sequence = 0
  return async function ossRequest(operation, key, request, appendPosition) {
    if (operation !== 'GetBucketVersioning' && (typeof key !== 'string' || !key.startsWith(`${workspace}/`) || key.length === workspace.length + 1
      || key.split('/').some(part => part === '.' || part === '..') || /[\\\0]/.test(key))) {
      throw new Error('P0 OSS object key must stay within the current run prefix')
    }
    const entry = {
      candidate, workspace, sequence: ++sequence, operation, utc: new Date().toISOString(),
      keySha256: key === undefined ? undefined : createHash('sha256').update(key).digest('hex'),
      appendPosition,
    }
    let result
    try {
      result = await request()
    } catch (error) {
      const code = typeof error?.code === 'string' && /^[A-Za-z][A-Za-z_]{0,63}$/.test(error.code) ? error.code : undefined
      const status = validStatus(error?.status)
      const requestId = validRequestId(error?.requestId)
      console.log(`P0 OSS request: ${JSON.stringify({ ...entry, ok: false, status, code, requestId })}`)
      const details = [code, status, requestId && `request ID ${requestId}`].filter(value => value !== undefined)
      throw Object.assign(new Error(`OSS ${operation} failed${details.length ? ` (${details.join(', ')})` : ''}`), { code })
    }
    const status = validStatus(result?.res?.status ?? result?.status)
    const requestId = validRequestId(result?.res?.headers?.['x-oss-request-id'])
    console.log(`P0 OSS request: ${JSON.stringify({ ...entry, ok: true, status, requestId })}`)
    return result
  }
}

/** Shared live fixture for the storage and native probes. */
export async function openLiveOssFixture(candidate) {
  if (!['a', 'b', 'storage'].includes(candidate)) throw new Error('Unknown P0 OSS fixture candidate')
  const required = key => {
    const name = `SEAMFOLD_P0_OSS_${key}`
    const value = process.env[name]
    if (!value) throw new Error(`Missing ${name}`)
    return value
  }
  const endpoint = URL.parse(required('ENDPOINT'))
  const bucket = required('BUCKET')
  if (!endpoint || endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash
      || endpoint.pathname !== '/' || endpoint.hostname.startsWith(`${bucket}.`)) {
    throw new Error('P0 requires the HTTPS regional OSS endpoint with the bucket configured separately')
  }
  const prefix = required('PREFIX')
  if (!/^[a-z0-9-]+(?:\/[a-z0-9-]+)*$/.test(prefix)) throw new Error('Invalid P0 OSS test prefix')
  const options = {
    endpoint: endpoint.href,
    bucket,
    region: required('REGION'),
    accessKeyId: required('ACCESS_KEY_ID'),
    accessKeySecret: required('ACCESS_KEY_SECRET'),
    stsToken: required('STS_TOKEN'),
    retryMax: 0,
    timeout: 10_000,
    authorizationV4: true,
  }
  const workspace = `${prefix}/p0-${candidate}-${randomUUID()}`
  const ossRequest = createScopedOssRequest(candidate, workspace)
  const preflight = new OSS(options)
  assertAppendJournalBucketVersioning(await ossRequest('GetBucketVersioning', undefined, () => preflight.getBucketVersioning(bucket)))
  console.log(`P0 live OSS run prefix: ${workspace}`)
  return {
    workspace,
    client() {
      const sdk = new OSS(options)
      return new AliOssWorkspaceObjects({
        options: sdk.options,
        get: (key, options) => ossRequest('GetObject', key, () => sdk.get(key, options)),
        head: key => ossRequest('HeadObject', key, () => sdk.head(key)),
        put: (key, body, options) => ossRequest('PutObject', key, () => sdk.put(key, body, options)),
        append: (key, body, options) => ossRequest('AppendObject', key, () => sdk.append(key, body, options), Number(options.position)),
      })
    },
    isAppendConflict: error => error instanceof AppendPositionConflict,
  }
}
