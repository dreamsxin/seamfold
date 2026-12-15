import { Buffer } from 'node:buffer'
import { AppendPositionConflict, type WorkspaceObjects } from '../src/workspace-objects.ts'

export class MemoryObjects implements WorkspaceObjects {
  readonly values = new Map<string, Uint8Array>()
  onAppend: ((commit: () => void) => Promise<void>) | undefined

  async read(key: string, maxBytes: number): Promise<Uint8Array | undefined> {
    const body = this.values.get(key)
    if (body && body.byteLength > maxBytes) throw new Error('read limit')
    return body?.slice()
  }

  async create(key: string, body: Uint8Array): Promise<void> {
    if (this.values.has(key)) throw new Error('duplicate object key')
    this.values.set(key, body.slice())
  }

  async append(key: string, position: number, body: Uint8Array): Promise<void> {
    const commit = () => {
      const journal = this.values.get(key) ?? new Uint8Array()
      if (position !== journal.length) throw new AppendPositionConflict()
      this.values.set(key, Buffer.concat([journal, body]))
    }
    if (this.onAppend) await this.onAppend(commit)
    else commit()
  }
}
