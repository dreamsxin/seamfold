import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assertAppendJournalBucketVersioning } from '../src/append-journal-preflight.mjs'

test('allows only a bucket that has never entered object versioning', () => {
  assert.doesNotThrow(() => assertAppendJournalBucketVersioning({ versionStatus: undefined }))
  assert.doesNotThrow(() => assertAppendJournalBucketVersioning({ versionStatus: null }))
  assert.throws(() => assertAppendJournalBucketVersioning({ versionStatus: 'Enabled' }), /versioning never enabled/)
  assert.throws(() => assertAppendJournalBucketVersioning({ versionStatus: 'Suspended' }), /versioning never enabled/)
  assert.throws(() => assertAppendJournalBucketVersioning({}), /cannot verify/)
  assert.throws(() => assertAppendJournalBucketVersioning(undefined), /cannot verify/)
  assert.throws(() => assertAppendJournalBucketVersioning({ versionStatus: false }), /versioning never enabled/)
})
