import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const liveOssRequested = process.env.SEAMFOLD_P0_LIVE_OSS !== undefined

export async function openNativeLiveOss(candidate) {
  if (process.env.SEAMFOLD_P0_LIVE_OSS !== '1') throw new Error('Set SEAMFOLD_P0_LIVE_OSS=1 for an approved OSS acceptance run')
  const repo = process.env.SEAMFOLD_REPO
  if (!repo || !isAbsolute(repo)) throw new Error('SEAMFOLD_REPO must be an absolute Seamfold checkout path')
  const fixture = pathToFileURL(join(repo, 'providers/oss-fs/tests/live-oss-fixture.mjs'))
  const { openLiveOssFixture } = await import(fixture.href)
  return openLiveOssFixture(candidate)
}
