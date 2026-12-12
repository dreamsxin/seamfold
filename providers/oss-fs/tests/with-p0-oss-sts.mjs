import { spawn } from 'node:child_process'

const required = name => {
  const value = process.env[name]
  if (!value) throw new Error(`Missing ${name}`)
  return value
}

async function main() {
  const [separator, command, ...args] = process.argv.slice(2)
  if (separator !== '--' || !command) throw new Error('Usage: node with-p0-oss-sts.mjs -- <probe command> [arguments]')

  const bucket = required('SEAMFOLD_P0_OSS_BUCKET')
  const prefix = required('SEAMFOLD_P0_OSS_PREFIX')
  const role = required('SEAMFOLD_P0_OSS_ROLE_ARN')
  const account = /^acs:ram::(\d{16}):role\/[a-z0-9][a-z0-9-]*$/.exec(role)?.[1]
  if (!account || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) || !/^[a-z0-9-]+(?:\/[a-z0-9-]+)*$/.test(prefix)) {
    throw new Error('Invalid P0 OSS bucket, prefix, or RAM role ARN')
  }
  const resource = `acs:oss:*:${account}:${bucket}`
  const policy = {
    Version: '1',
    Statement: [
      { Effect: 'Allow', Action: ['oss:GetBucketVersioning'], Resource: [resource] },
      { Effect: 'Allow', Action: ['oss:GetObject', 'oss:PutObject'], Resource: [`${resource}/${prefix}/*`] },
    ],
  }
  const accessKeyId = required('ALIBABA_CLOUD_ACCESS_KEY_ID')
  const accessKeySecret = required('ALIBABA_CLOUD_ACCESS_KEY_SECRET')
  // The SDK's debug output can include the signature and raw request details.
  const env = { ...process.env }
  for (const name of ['DEBUG', 'NODE_DEBUG', 'NODE_DEBUG_NATIVE', 'ALIBABA_CLOUD_ACCESS_KEY_ID', 'ALIBABA_CLOUD_ACCESS_KEY_SECRET']) {
    delete process.env[name]
    delete env[name]
  }
  const { default: OSS } = await import('ali-oss')
  const sts = new OSS.STS({ accessKeyId, accessKeySecret, timeout: '15s' })
  let credentials
  try {
    ({ credentials } = await sts.assumeRole(role, policy, 3600, 'seamfold-p0-oss'))
  } catch (error) {
    const code = typeof error?.code === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(error.code) ? error.code : 'UnknownError'
    const status = Number.isInteger(error?.status) ? `, HTTP ${error.status}` : ''
    throw new Error(`STS AssumeRole failed (${code}${status})`)
  }
  const { AccessKeyId, AccessKeySecret, SecurityToken } = credentials ?? {}
  if (!AccessKeyId || !AccessKeySecret || !SecurityToken) throw new Error('STS AssumeRole returned an incomplete credential')
  const child = spawn(command, args, {
    stdio: 'inherit',
    env: {
      ...env,
      SEAMFOLD_P0_OSS_ACCESS_KEY_ID: AccessKeyId,
      SEAMFOLD_P0_OSS_ACCESS_KEY_SECRET: AccessKeySecret,
      SEAMFOLD_P0_OSS_STS_TOKEN: SecurityToken,
    },
  })
  const outcome = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => resolve(code ?? 1))
  })
  process.exitCode = outcome
}

try {
  await main()
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
