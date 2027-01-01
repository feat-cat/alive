/**
 * Tests for the Blob persistence helpers (`_blob-tools.ts`): key scoping,
 * normalization and the injectable store mock read/write path.
 */
import { afterEach, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  blobDeleteTool,
  blobEditTool,
  blobReadTool,
  blobWriteTool,
  deleteBlobKey,
  injectBlobStoreForTesting,
  listBlobKeys,
  normalizeBlobKey,
  readBlobText,
  scopedBlobKey,
  writeBlobText,
} from '../agents/_blob-tools.ts'
import { SELF_ID } from '../agents/_shared.ts'
import { makeContext, makeMockBlobStore } from './_helpers.ts'

afterEach(() => {
  injectBlobStoreForTesting(null)
})

describe('normalizeBlobKey', () => {
  test('normalizes separators and returns a clean relative key', () => {
    assert.equal(normalizeBlobKey('workspace/a/b.ts'), 'workspace/a/b.ts')
    assert.equal(normalizeBlobKey('workspace\\a\\b.ts'), 'workspace/a/b.ts')
    assert.equal(normalizeBlobKey('  memory/MEMORY.md  '), 'memory/MEMORY.md')
  })
  test('rejects escaping, absolute and empty keys', () => {
    assert.equal(normalizeBlobKey(''), null)
    assert.equal(normalizeBlobKey('  '), null)
    assert.equal(normalizeBlobKey('/abs'), null)
    assert.equal(normalizeBlobKey('../evil'), null)
    assert.equal(normalizeBlobKey('a/./b'), null)
    assert.equal(normalizeBlobKey('a/../b'), null)
  })
})

describe('scopedBlobKey', () => {
  test('keeps memory/ keys global (not conversation-scoped)', () => {
    assert.equal(scopedBlobKey(SELF_ID, 'memory/MEMORY.md'), 'memory/MEMORY.md')
    assert.equal(scopedBlobKey('eo-play', 'memory/DREAMS.md'), 'memory/DREAMS.md')
  })
  test('scopes other keys under projects/<conversation>/', () => {
    assert.equal(scopedBlobKey(SELF_ID, 'workspace/src/a.ts'), 'projects/eo-self/workspace/src/a.ts')
    assert.equal(scopedBlobKey('eo-play', 'notes.md'), 'projects/eo-play/notes.md')
  })
  test('throws on invalid keys', () => {
    assert.throws(() => scopedBlobKey(SELF_ID, '../evil'), /Invalid blob key/)
  })
  test('rejects _internal/ keys (system-reserved, AI-inaccessible)', () => {
    assert.throws(() => scopedBlobKey(SELF_ID, '_internal/dnd.json'), /No permission/)
    assert.throws(() => scopedBlobKey(SELF_ID, '_internal/turn-active-eo-self.json'), /No permission/)
  })
})

describe('injected blob store read/write', () => {
  test('writeBlobText then readBlobText round-trips through the mock store', async () => {
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const context = makeContext({})

    await writeBlobText(context, SELF_ID, 'workspace/hello.txt', 'hi')
    assert.equal(blob.blobMap.get('projects/eo-self/workspace/hello.txt'), 'hi')

    const text = await readBlobText(context, SELF_ID, 'workspace/hello.txt')
    assert.equal(text, 'hi')
  })

  test('memory/ keys bypass the project scope in the mock store', async () => {
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const context = makeContext({})

    await writeBlobText(context, SELF_ID, 'memory/MEMORY.md', 'persist')
    assert.equal(blob.blobMap.get('memory/MEMORY.md'), 'persist')
  })

  test('listBlobKeys returns scoped keys for a prefix', async () => {
    const blob = makeMockBlobStore({
      'projects/eo-self/workspace/a.ts': '1',
      'projects/eo-self/workspace/sub/b.ts': '2',
      'projects/eo-play/workspace/c.ts': '3',
      'memory/MEMORY.md': '4',
    })
    injectBlobStoreForTesting(blob)
    const context = makeContext({})

    const keys = await listBlobKeys(context, SELF_ID, 'workspace')
    assert.deepEqual(keys.sort(), [
      'projects/eo-self/workspace/a.ts',
      'projects/eo-self/workspace/sub/b.ts',
    ])
  })

  test('deleteBlobKey removes the scoped key', async () => {
    const blob = makeMockBlobStore({ 'projects/eo-self/notes.md': 'x' })
    injectBlobStoreForTesting(blob)
    await deleteBlobKey(makeContext({}), SELF_ID, 'notes.md')
    assert.equal(blob.blobMap.has('projects/eo-self/notes.md'), false)
  })

  test('listBlobKeys never surfaces _internal/ keys, even for a bare list', async () => {
    const blob = makeMockBlobStore({
      'projects/eo-self/workspace/a.ts': '1',
      '_internal/dnd.json': '{"expiresAt":1,"blocked":["user"]}',
      '_internal/queue-eo-self.json': '[]',
    })
    injectBlobStoreForTesting(blob)
    const context = makeContext({})

    // A bare list (no prefix) must not return any _internal/ key.
    const all = await listBlobKeys(context, SELF_ID, '')
    assert.ok(!all.some((key) => key.startsWith('_internal/')), 'bare list leaks _internal/ keys')

    // Listing the _internal/ prefix itself yields nothing.
    const internal = await listBlobKeys(context, SELF_ID, '_internal')
    assert.deepEqual(internal, [])
    const deeper = await listBlobKeys(context, SELF_ID, '_internal/')
    assert.deepEqual(deeper, [])
  })
})

describe('blob write/edit tools', () => {
  test('blobWriteTool requires a key', async () => {
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const result = await blobWriteTool(makeContext({}), SELF_ID, { content: 'x' })
    assert.equal(result.isError, true)
    assert.match(result.content, /requires "key"/)
  })

  test('blobEditTool errors when the key does not exist', async () => {
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const patch = `*** Begin Patch
*** Update File: notes.md
-old
+new
*** End Patch`
    const result = await blobEditTool(makeContext({}), SELF_ID, { key: 'memory/notes.md', input: patch })
    assert.equal(result.isError, true)
    assert.match(result.content, /not found/)
  })

  test('blobEditTool applies a one-file patch through the injected store', async () => {
    const blob = makeMockBlobStore({ 'memory/notes.md': 'old line\n' })
    injectBlobStoreForTesting(blob)
    const patch = `*** Begin Patch
*** Update File: notes.md
-old line
+new line
*** End Patch`
    const result = await blobEditTool(makeContext({}), SELF_ID, { key: 'memory/notes.md', input: patch })
    assert.equal(result.isError, undefined)
    assert.equal(blob.blobMap.get('memory/notes.md'), 'new line\n')
  })

  test('blobEditTool rejects patches touching more than one file', async () => {
    const blob = makeMockBlobStore({ 'memory/notes.md': 'a\nb\n' })
    injectBlobStoreForTesting(blob)
    const patch = `*** Begin Patch
*** Update File: notes.md
-a
+x
*** Update File: other.txt
-b
+y
*** End Patch`
    const result = await blobEditTool(makeContext({}), SELF_ID, { key: 'memory/notes.md', input: patch })
    assert.equal(result.isError, true)
    assert.match(result.content, /exactly one file/)
  })

  test('blobDeleteTool deletes a scoped key', async () => {
    const blob = makeMockBlobStore({ 'projects/eo-self/notes.md': 'x' })
    injectBlobStoreForTesting(blob)
    const result = await blobDeleteTool(makeContext({}), SELF_ID, { key: 'notes.md' })
    assert.equal(result.isError, undefined)
    assert.equal(blob.blobMap.has('projects/eo-self/notes.md'), false)
  })

  test('all blob tools hard-block _internal/ keys without touching the store', async () => {
    const blob = makeMockBlobStore({
      '_internal/dnd.json': '{"expiresAt":9999999999999,"blocked":["timer"]}',
    })
    injectBlobStoreForTesting(blob)
    const context = makeContext({})
    const internalKey = '_internal/dnd.json'

    const read = await blobReadTool(context, SELF_ID, { key: internalKey })
    assert.equal(read.isError, true)
    assert.match(read.content, /No permission/)

    const write = await blobWriteTool(context, SELF_ID, { key: internalKey, content: 'x' })
    assert.equal(write.isError, true)
    assert.match(write.content, /No permission/)

    const edit = await blobEditTool(context, SELF_ID, {
      key: internalKey,
      input: '*** Begin Patch\n*** Update File: dnd.json\n-a\n+b\n*** End Patch',
    })
    assert.equal(edit.isError, true)
    assert.match(edit.content, /No permission/)

    const del = await blobDeleteTool(context, SELF_ID, { key: internalKey })
    assert.equal(del.isError, true)
    assert.match(del.content, /No permission/)

    // The system key was never read, modified or deleted.
    assert.equal(blob.blobMap.get(internalKey), '{"expiresAt":9999999999999,"blocked":["timer"]}')
  })
})

describe('blob_read media support (asMedia)', () => {
  test('default (no asMedia) still reads text and clamps to 8000 chars', async () => {
    const blob = makeMockBlobStore({ 'projects/eo-self/a.png': 'not-really-an-image' })
    injectBlobStoreForTesting(blob)
    const result = await blobReadTool(makeContext({}), SELF_ID, { key: 'a.png' })
    assert.equal(result.isError, undefined)
    assert.equal(result.content, 'not-really-an-image')
    assert.equal(result.media, undefined, 'no asMedia → no media array')
  })

  test('asMedia returns a base64 image_url for an image extension', async () => {
    const blob = makeMockBlobStore({ 'projects/eo-self/photo.png': 'fake-png-bytes' })
    injectBlobStoreForTesting(blob)
    const result = await blobReadTool(makeContext({}), SELF_ID, { key: 'photo.png', asMedia: true })
    assert.equal(result.isError, undefined)
    assert.equal(result.content, '')
    const media = result.media
    assert.ok(media && media.length === 1, 'asMedia must return one media part')
    assert.equal(media[0]?.type, 'image_url')
    assert.match(media[0]?.image_url.url ?? '', /^data:image\/png;base64,/)
  })

  test('asMedia returns a base64 image_url for an SVG key (image/svg+xml)', async () => {
    const blob = makeMockBlobStore({ 'projects/eo-self/diagram.svg': '<svg/>' })
    injectBlobStoreForTesting(blob)
    const result = await blobReadTool(makeContext({}), SELF_ID, { key: 'diagram.svg', asMedia: true })
    assert.equal(result.isError, undefined)
    assert.equal(result.content, '')
    const media = result.media
    assert.ok(media && media.length === 1, 'asMedia on SVG must return one media part')
    assert.equal(media[0]?.type, 'image_url')
    assert.match(media[0]?.image_url.url ?? '', /^data:image\/svg\+xml;base64,/)
  })

  test('asMedia clamps an oversized SVG to a 4MB hint, never shipping base64', async () => {
    const blob = makeMockBlobStore({ 'projects/eo-self/huge.svg': 'x'.repeat(8 * 1024 * 1024) })
    injectBlobStoreForTesting(blob)
    const result = await blobReadTool(makeContext({}), SELF_ID, { key: 'huge.svg', asMedia: true })
    assert.equal(result.isError, true)
    assert.match(result.content, /4MB/)
    assert.equal(result.media, undefined)
  })

  test('asMedia falls back to text for a non-image key', async () => {
    const blob = makeMockBlobStore({ 'projects/eo-self/notes.md': 'hello' })
    injectBlobStoreForTesting(blob)
    const result = await blobReadTool(makeContext({}), SELF_ID, { key: 'notes.md', asMedia: true })
    assert.equal(result.isError, undefined)
    assert.equal(result.content, 'hello')
    assert.equal(result.media, undefined, 'non-image key never gets a media array')
  })

  test('asMedia on a missing key is still an error', async () => {
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const result = await blobReadTool(makeContext({}), SELF_ID, { key: 'nope.png', asMedia: true })
    assert.equal(result.isError, true)
    assert.match(result.content, /not found/)
  })

  test('asMedia returns a readable text fallback when the stored string is huge (beyond 4MB)', async () => {
    const blob = makeMockBlobStore({ 'projects/eo-self/big.png': 'x'.repeat(8 * 1024 * 1024) })
    injectBlobStoreForTesting(blob)
    const result = await blobReadTool(makeContext({}), SELF_ID, { key: 'big.png', asMedia: true })
    assert.equal(result.isError, true)
    assert.match(result.content, /4MB/)
    assert.equal(result.media, undefined)
  })
})
