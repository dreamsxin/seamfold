import { Buffer } from 'node:buffer'

/** All keys are chosen by the trusted workspace store. */
export interface WorkspaceObjects {
  read(key: string, maxBytes: number): Promise<Uint8Array | undefined>
  create(key: string, body: Uint8Array): Promise<void>
  append(key: string, position: number, body: Uint8Array): Promise<void>
}

export class AppendPositionConflict extends Error {}

interface AliOssResult {
  content?: Buffer
  nextAppendPosition?: string | number
  res: { status: number; headers: Record<string, unknown> }
}

/** Narrow surface of ali-oss. Use a dedicated bucket client with retryMax: 0. */
export interface AliOssClient {
  options: { retryMax?: number }
  get(key: string, options: { headers: Record<string, string> }): Promise<AliOssResult>
  head(key: string): Promise<AliOssResult>
  put(key: string, body: Buffer, options: { headers: Record<string, string> }): Promise<AliOssResult>
  append(key: string, body: Buffer, options: { position: string }): Promise<AliOssResult>
}

export class AliOssWorkspaceObjects implements WorkspaceObjects {
  private readonly client: AliOssClient

  constructor(client: AliOssClient) {
    if (client.options.retryMax !== 0) throw new Error('P0 OSS client requires retryMax: 0')
    this.client = client
  }

  async read(key: string, maxBytes: number): Promise<Uint8Array | undefined> {
    try {
      const result = await this.client.get(key, { headers: { Range: `bytes=0-${maxBytes}` } })
      const body = result.content
      if (!body || body.byteLength > maxBytes) throw new Error('missing or oversized OSS response')
      if (result.res.status === 206) {
        const range = /^bytes 0-(\d+)\/(\d+)$/.exec(String(result.res.headers['content-range']))
        if (!range || Number(range[1]) + 1 !== body.byteLength || Number(range[2]) !== body.byteLength) {
          throw new Error('incomplete OSS workspace object')
        }
      } else if (result.res.status !== 200) {
        throw new Error('unexpected OSS read status')
      }
      return body
    } catch (error) {
      if (errorCode(error) === 'NoSuchKey') return undefined
      // OSS may reject a range request for an empty object. The caller must
      // distinguish an existing empty file from a missing or unreadable object.
      if (errorCode(error) === 'InvalidRange') {
        const result = await this.client.head(key)
        if (result.res.status === 200 && String(result.res.headers['content-length']) === '0') return new Uint8Array()
      }
      throw error
    }
  }

  async create(key: string, body: Uint8Array): Promise<void> {
    await this.client.put(key, Buffer.from(body), { headers: { 'x-oss-forbid-overwrite': 'true' } })
  }

  async append(key: string, position: number, body: Uint8Array): Promise<void> {
    try {
      const result = await this.client.append(key, Buffer.from(body), { position: String(position) })
      if (Number(result.nextAppendPosition) !== position + body.byteLength) {
        throw new Error('OSS append acknowledgement has an unexpected position')
      }
    } catch (error) {
      if (errorCode(error) === 'PositionNotEqualToLength') throw new AppendPositionConflict()
      throw error
    }
  }
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
}
