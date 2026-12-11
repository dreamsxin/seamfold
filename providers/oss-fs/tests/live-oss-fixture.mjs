import { randomUUID } from 'node:crypto'
import OSS from 'ali-oss'
import { AliOssWorkspaceObjects, AppendPositionConflict } from '../src/workspace-objects.ts'
import { assertAppendJournalBucketVersioning } from '../src/append-journal-preflight.mjs'

// SDK errors can contain raw XML or request details. Keep only the metadata
// needed to diagnose failures and map expected OSS conflicts.
async function ossRequest(operation, request) {
  try {
    return await request()
  } catch (error) {
    const code = typeof error?.code === 'string' && /^[A-Za-z][A-Za-z_]{0,63}$/.test(error.code) ? error.code : undefined
    const status = Number.isInteger(error?.status) ? error.status : undefined
    const requestId = typeof error?.requestId === 'string' && /^[a-f0-9]{24,32}$/i.test(error.requestId)
      ? error.requestId : undefined
    const details = [code, status, requestId && `request ID ${requestId}`].filter(value => value !== undefined)
    throw Object.assign(new Error(`OSS ${operation} failed${details.length ? ` (${details.join(', ')})` : ''}`), { code })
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
  const preflight = new OSS(options)
  assertAppendJournalBucketVersioning(await ossRequest('GetBucketVersioning', () => preflight.getBucketVersioning(bucket)))
  const workspace = `${prefix}/p0-${candidate}-${randomUUID()}`
  console.log(`P0 live OSS run prefix: ${workspace}`)
  return {
    workspace,
    client() {
      const sdk = new OSS(options)
      return new AliOssWorkspaceObjects({
        options: sdk.options,
        get: (...args) => ossRequest('GetObject', () => sdk.get(...args)),
        head: (...args) => ossRequest('HeadObject', () => sdk.head(...args)),
        put: (...args) => ossRequest('PutObject', () => sdk.put(...args)),
        append: (...args) => ossRequest('AppendObject', () => sdk.append(...args)),
      })
    },
    isAppendConflict: error => error instanceof AppendPositionConflict,
  }
}
