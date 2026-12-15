import { AppendPositionConflict } from './oss-fs/src/workspace-objects.ts'
import { createServer } from 'node:http'

const limit = 16 * 1024 * 1024

export class P0HttpWorkspaceObjects {
  constructor(endpoint, token) {
    this.endpoint = new URL(endpoint)
    this.token = token
  }

  async request(operation, payload) {
    const response = await fetch(new URL(operation, this.endpoint), {
      method: 'POST',
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    })
    if (response.status === 409) throw Object.assign(new Error('object position conflict'), { conflict: true })
    if (response.status === 404) return undefined
    if (!response.ok) throw new Error(`test workspace service returned ${response.status}`)
    return response.json()
  }

  async read(key, maxBytes) {
    const value = await this.request('read', { key, maxBytes })
    return value === undefined || value.body === null ? undefined : Buffer.from(value.body, 'base64')
  }

  async create(key, body) {
    await this.request('create', { key, body: Buffer.from(body).toString('base64') })
  }

  async append(key, position, body) {
    try {
      await this.request('append', { key, position, body: Buffer.from(body).toString('base64') })
    } catch (error) {
      if (error?.conflict) {
        throw new AppendPositionConflict()
      }
      throw error
    }
  }
}

function safeKey(value) {
  return typeof value === 'string' && value.length < 1024 && !value.includes('\\')
    && !value.includes('\0') && !value.split('/').some(part => part === '..' || part === '.')
}

export function startP0HttpWorkspaceObjects() {
  const token = `${crypto.randomUUID()}${crypto.randomUUID()}`
  const entries = new Map()
  let queue = Promise.resolve()
  const serial = action => {
    const result = queue.then(action)
    queue = result.catch(() => undefined)
    return result
  }
  const server = createServer(async (request, response) => {
    let body = Buffer.alloc(0)
    try {
      if (request.method !== 'POST' || request.headers.authorization !== `Bearer ${token}`) {
        response.writeHead(404).end()
        return
      }
      for await (const chunk of request) {
        body = Buffer.concat([body, chunk])
        if (body.length > limit) throw new Error('test request too large')
      }
      const input = JSON.parse(body.toString('utf8'))
      if (!safeKey(input.key)) throw new Error('invalid test object key')
      const output = await serial(async () => {
        if (request.url === '/read') {
          const value = entries.get(input.key)
          if (value && value.byteLength > input.maxBytes) throw new Error('test object exceeds read limit')
          return { status: 200, value: { body: value === undefined ? null : value.toString('base64') } }
        }
        if (request.url === '/create') {
          if (entries.has(input.key)) return { status: 409, value: null }
          entries.set(input.key, Buffer.from(input.body, 'base64'))
          return { status: 200, value: null }
        }
        if (request.url === '/append') {
          const current = entries.get(input.key) ?? Buffer.alloc(0)
          if (input.position !== current.byteLength) return { status: 409, value: null }
          entries.set(input.key, Buffer.concat([current, Buffer.from(input.body, 'base64')]))
          return { status: 200, value: null }
        }
        return { status: 404, value: null }
      })
      response.writeHead(output.status, { 'content-type': 'application/json' })
      response.end(JSON.stringify(output.value))
    } catch (error) {
      response.writeHead(400, { 'content-type': 'text/plain' }).end(String(error?.message ?? error))
    }
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') return reject(new Error('unexpected local OSS simulator address'))
      resolve({
        endpoint: `http://127.0.0.1:${address.port}/`, token,
        close: () => new Promise((done, fail) => server.close(error => error ? fail(error) : done())),
      })
    })
  })
}
