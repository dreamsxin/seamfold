import { createServer } from 'node:http'
import { AppendPositionConflict } from './oss-fs/src/workspace-objects.ts'

const maxRequestBytes = 16 * 1024 * 1024

export class P0HttpWorkspaceObjects {
  constructor(endpoint, token) {
    this.endpoint = new URL(endpoint)
    this.token = token
  }

  async request(operation, payload) {
    const response = await fetch(new URL(operation, this.endpoint), {
      method: 'POST',
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(10_000),
    })
    if (response.status === 409) throw new AppendPositionConflict()
    if (response.status === 404) return undefined
    if (!response.ok) throw new Error(`loopback workspace object endpoint returned ${response.status}`)
    return response.json()
  }

  async read(key, maxBytes) {
    const result = await this.request('read', { key, maxBytes })
    return result?.body === null || result === undefined ? undefined : Buffer.from(result.body, 'base64')
  }

  async create(key, body) {
    await this.request('create', { key, body: Buffer.from(body).toString('base64') })
  }

  async append(key, position, body) {
    await this.request('append', { key, position, body: Buffer.from(body).toString('base64') })
  }
}

function validObjectKey(key) {
  return typeof key === 'string' && key.length > 0 && key.length < 1024 && !key.includes('\\')
    && !key.includes('\0') && !key.split('/').some(part => part === '.' || part === '..')
}

export function startP0WorkspaceObjectsServer({ workspace, backend, isAppendConflict } = {}) {
  if (backend && !workspace) throw new Error('An OSS bridge requires an isolated workspace prefix')
  const token = `${crypto.randomUUID()}${crypto.randomUUID()}`
  const objects = new Map()
  let serial = Promise.resolve()
  const transaction = action => {
    const result = serial.then(action)
    serial = result.catch(() => undefined)
    return result
  }
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== 'POST' || request.headers.authorization !== `Bearer ${token}`) {
        response.writeHead(404).end()
        return
      }
      const chunks = []
      let length = 0
      for await (const chunk of request) {
        length += chunk.length
        if (length > maxRequestBytes) throw new Error('test object request exceeds limit')
        chunks.push(chunk)
      }
      const input = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (!validObjectKey(input.key) || (workspace && !input.key.startsWith(`${workspace}/`))) {
        throw new Error('invalid test workspace object key')
      }
      const output = await transaction(async () => {
        if (request.url === '/read') {
          const body = backend ? await backend.read(input.key, input.maxBytes) : objects.get(input.key)
          if (body && body.byteLength > input.maxBytes) throw new Error('synthetic object exceeds read bound')
          return { status: 200, value: { body: body === undefined ? null : Buffer.from(body).toString('base64') } }
        }
        if (request.url === '/create') {
          if (backend) {
            await backend.create(input.key, Buffer.from(input.body, 'base64'))
            return { status: 200, value: null }
          }
          if (objects.has(input.key)) return { status: 409, value: null }
          objects.set(input.key, Buffer.from(input.body, 'base64'))
          return { status: 200, value: null }
        }
        if (request.url === '/append') {
          if (backend) {
            await backend.append(input.key, input.position, Buffer.from(input.body, 'base64'))
            return { status: 200, value: null }
          }
          const existing = objects.get(input.key) ?? Buffer.alloc(0)
          if (input.position !== existing.byteLength) return { status: 409, value: null }
          objects.set(input.key, Buffer.concat([existing, Buffer.from(input.body, 'base64')]))
          return { status: 200, value: null }
        }
        return { status: 404, value: null }
      })
      response.writeHead(output.status, { 'content-type': 'application/json' })
      response.end(JSON.stringify(output.value))
    } catch (error) {
      const conflict = isAppendConflict?.(error)
      response.writeHead(conflict ? 409 : 400).end()
    }
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') return reject(new Error('test object server did not bind TCP'))
      resolve({
        endpoint: `http://127.0.0.1:${address.port}/`, token,
        close: () => new Promise((done, fail) => server.close(error => error ? fail(error) : done())),
      })
    })
  })
}
