/**
 * Tests for the "AI delivers a blob file to the user" feature:
 *
 *  1. `send_file_to_user` tool — registered by `buildTools`, returns a
 *     `ToolResult.deliverFile` intent (key/name/mime/size), validates args.
 *  2. `GET /file` endpoint — auth, privacy (memory/_internal rejected), 404 for
 *     missing keys, correct bytes + Content-Type + Content-Disposition.
 *  3. Streaming /chat — a turn that calls send_file_to_user emits `file` SSE
 *     events (key/name/mime/size/url) before [DONE].
 *  4. Non-streaming /chat (`?stream=false`) and heartbeat — the JSON envelope
 *     carries a `files` field.
 */
import { beforeEach, afterEach, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mock } from 'node:test'
import { injectBlobStoreForTesting } from '../agents/_blob-tools.ts'
import { onRequest as chatOnRequest, runChat } from '../agents/chat.ts'
import { onRequest as fileOnRequest } from '../agents/file.ts'
import { buildTools } from '../agents/_tools.ts'
import { SELF_ID, type Env } from '../agents/_shared.ts'
import { SELF_STATE_KEY } from '../agents/_state.ts'
import { setLlmRetryForTesting } from '../agents/_llm.ts'
import {
  gatewayEnv,
  makeContext,
  makeMockBlobStore,
  makeMockStore,
  type MockStore,
} from './_helpers.ts'

const INSTANT_RETRY = { maxRetries: 3, backoffMs: [0, 0, 0] as const }

beforeEach(() => {
  setLlmRetryForTesting(INSTANT_RETRY)
})

afterEach(() => {
  mock.restoreAll()
  injectBlobStoreForTesting(null)
  setLlmRetryForTesting(null)
})

function llmTextResponse(content: string): unknown {
  return { choices: [{ message: { content } }] }
}

function llmToolCallResponse(name: string, args: Record<string, unknown>): unknown {
  return {
    choices: [
      {
        message: {
          content: '',
          tool_calls: [
            { id: 'call_1', type: 'function', function: { name, arguments: JSON.stringify(args) } },
          ],
        },
      },
    ],
  }
}

/** Minimal MakersContext with gateway env + a real store. */
function ctxWith(store: MockStore, extra: Partial<ReturnType<typeof makeContext>> = {}): ReturnType<typeof makeContext> {
  return makeContext({ store, env: gatewayEnv() as Env, ...extra })
}

function selfStateStore(): MockStore {
  return makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: { lastActivityAt: 0, created: 1 } } })
}

/* ------------------------------------------------------------------ */
/* 1. send_file_to_user tool                                          */
/* ------------------------------------------------------------------ */

describe('send_file_to_user tool', () => {
  test('is registered by buildTools with flat key/description parameters', async () => {
    const blob = makeMockBlobStore({ 'projects/eo-self/uploads/1-note.md': 'hello' })
    injectBlobStoreForTesting(blob)
    const tools = buildTools({ context: makeContext({ store: makeMockStore(), env: {} }), conversationId: SELF_ID })
    const def = tools.definitions.find((tool) => tool.name === 'send_file_to_user')
    assert.ok(def, 'send_file_to_user is registered')
    // Flat property map (not a full JSON Schema), like every handwritten tool.
    const params = def?.parameters as Record<string, unknown>
    assert.deepEqual(params.key, { type: 'string', description: '要发给用户的 blob key（Blob 里的键，如 uploads/…，通常来自消息告知的 key）' })
    assert.deepEqual(params.description, { type: 'string', description: '可选，给用户的一句话说明' })
  })

  test('run returns a deliverFile intent with key/name/mime/size', async () => {
    const blob = makeMockBlobStore({ 'projects/eo-self/uploads/1234-photo.png': 'fake-png-bytes' })
    injectBlobStoreForTesting(blob)
    const context = makeContext({ store: makeMockStore(), env: {} })
    const tools = buildTools({ context, conversationId: SELF_ID })
    const result = await tools.run('send_file_to_user', { key: 'uploads/1234-photo.png' }, undefined)
    assert.equal(result.isError, undefined)
    assert.equal(result.declined, undefined)
    assert.ok(result.deliverFile, 'run returns a deliverFile intent')
    assert.equal(result.deliverFile?.key, 'uploads/1234-photo.png')
    assert.equal(result.deliverFile?.name, '1234-photo.png')
    assert.equal(result.deliverFile?.mime, 'image/png')
    assert.equal(result.deliverFile?.size, 'fake-png-bytes'.length)
    assert.match(result.content, /已准备发送文件/)
  })

  test('run rejects a missing key', async () => {
    injectBlobStoreForTesting(makeMockBlobStore())
    const context = makeContext({ store: makeMockStore(), env: {} })
    const tools = buildTools({ context, conversationId: SELF_ID })
    const result = await tools.run('send_file_to_user', {}, undefined)
    assert.equal(result.isError, true)
    assert.equal(result.deliverFile, undefined)
  })

  test('run rejects a privacy key (memory/ or _internal/)', async () => {
    const blob = makeMockBlobStore({ 'memory/MEMORY.md': 'private', '_internal/dnd.json': 'x' })
    injectBlobStoreForTesting(blob)
    const context = makeContext({ store: makeMockStore(), env: {} })
    const tools = buildTools({ context, conversationId: SELF_ID })
    for (const key of ['memory/MEMORY.md', '_internal/dnd.json']) {
      const result = await tools.run('send_file_to_user', { key }, undefined)
      assert.equal(result.isError, true, `${key} must be rejected`)
      assert.equal(result.deliverFile, undefined)
    }
  })

  test('run returns isError for a nonexistent blob key', async () => {
    injectBlobStoreForTesting(makeMockBlobStore())
    const context = makeContext({ store: makeMockStore(), env: {} })
    const tools = buildTools({ context, conversationId: SELF_ID })
    const result = await tools.run('send_file_to_user', { key: 'uploads/nope.md' }, undefined)
    assert.equal(result.isError, true)
    assert.match(result.content, /not found/)
  })

  test('run passes the description through to the deliverFile intent (P2-3)', async () => {
    const blob = makeMockBlobStore({ 'projects/eo-self/uploads/1234-photo.png': 'fake-png-bytes' })
    injectBlobStoreForTesting(blob)
    const context = makeContext({ store: makeMockStore(), env: {} })
    const tools = buildTools({ context, conversationId: SELF_ID })
    const result = await tools.run(
      'send_file_to_user',
      { key: 'uploads/1234-photo.png', description: '这是刚刚的截图。' },
      undefined,
    )
    assert.equal(result.isError, undefined)
    assert.ok(result.deliverFile, 'run returns a deliverFile intent')
    assert.equal(result.deliverFile?.description, '这是刚刚的截图。')
    // description is optional — omitted when not supplied.
    const noDesc = await tools.run('send_file_to_user', { key: 'uploads/1234-photo.png' }, undefined)
    assert.equal(noDesc.deliverFile?.description, undefined)
  })
})

/* ------------------------------------------------------------------ */
/* 2. GET /file endpoint                                             */
/* ------------------------------------------------------------------ */

describe('GET /file', () => {
  test('requires auth when ALIVE_AUTH_TOKEN is set', async () => {
    injectBlobStoreForTesting(makeMockBlobStore())
    const res = await fileOnRequest(makeContext({
      env: { ...gatewayEnv(), ALIVE_AUTH_TOKEN: 'secret' } as Env,
      url: '/file?key=uploads/1.png',
    }))
    assert.equal(res.status, 401)
  })

  test('serves bytes with correct Content-Type and inline Content-Disposition for an image', async () => {
    const blob = makeMockBlobStore({ 'projects/eo-self/uploads/1-photo.png': 'pngbytes' })
    injectBlobStoreForTesting(blob)
    const res = await fileOnRequest(makeContext({
      store: makeMockStore(),
      env: gatewayEnv() as Env,
      url: '/file?key=uploads/1-photo.png',
    }))
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'image/png')
    assert.match(res.headers.get('content-disposition') ?? '', /^inline; filename="1-photo\.png"/)
    assert.equal(await res.text(), 'pngbytes')
  })

  test('serves a non-image file as attachment download', async () => {
    const blob = makeMockBlobStore({ 'projects/eo-self/uploads/1-note.md': '# note' })
    injectBlobStoreForTesting(blob)
    const res = await fileOnRequest(makeContext({
      store: makeMockStore(),
      env: gatewayEnv() as Env,
      url: '/file?key=uploads/1-note.md',
    }))
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'application/octet-stream')
    assert.match(res.headers.get('content-disposition') ?? '', /^attachment; filename="1-note\.md"/)
    assert.equal(await res.text(), '# note')
  })

  test('rejects a memory/ key (privacy)', async () => {
    const blob = makeMockBlobStore({ 'memory/MEMORY.md': 'secret' })
    injectBlobStoreForTesting(blob)
    const res = await fileOnRequest(makeContext({
      store: makeMockStore(),
      env: gatewayEnv() as Env,
      url: '/file?key=memory/MEMORY.md',
    }))
    assert.equal(res.status, 400)
    assert.equal(blob.blobMap.get('memory/MEMORY.md'), 'secret')
  })

  test('rejects an _internal/ key (privacy)', async () => {
    const blob = makeMockBlobStore({ '_internal/dnd.json': 'x' })
    injectBlobStoreForTesting(blob)
    const res = await fileOnRequest(makeContext({
      store: makeMockStore(),
      env: gatewayEnv() as Env,
      url: '/file?key=_internal/dnd.json',
    }))
    assert.equal(res.status, 400)
  })

  test('returns 404 for a missing key', async () => {
    injectBlobStoreForTesting(makeMockBlobStore())
    const res = await fileOnRequest(makeContext({
      store: makeMockStore(),
      env: gatewayEnv() as Env,
      url: '/file?key=uploads/missing.png',
    }))
    assert.equal(res.status, 404)
  })

  test('returns 400 when key is missing', async () => {
    injectBlobStoreForTesting(makeMockBlobStore())
    const res = await fileOnRequest(makeContext({ store: makeMockStore(), env: gatewayEnv() as Env, url: '/file' }))
    assert.equal(res.status, 400)
  })

  test('sanitizes quotes / CR-LF in the Content-Disposition filename (P2-2, no header injection)', async () => {
    // The AI can craft a blob key whose basename contains `"` and CR/LF via
    // blob_write. Those are legal inside the key (normalizeBlobKey only rejects
    // escaping/empty/`..`), but must never reach the Content-Disposition header.
    const key = 'uploads/foo"bar\r\nx.txt'
    const blob = makeMockBlobStore({ [`projects/eo-self/${key}`]: 'x' })
    injectBlobStoreForTesting(blob)
    const res = await fileOnRequest(makeContext({
      store: makeMockStore(),
      env: gatewayEnv() as Env,
      url: `/file?key=${key}`,
    }))
    assert.equal(res.status, 200)
    const disposition = res.headers.get('content-disposition') ?? ''
    // No quote can escape the wrapper and no raw CR/LF (or other control char)
    // may appear inside the header value.
    assert.ok(!disposition.includes('\r'), 'no carriage return in Content-Disposition')
    assert.ok(!disposition.includes('\n'), 'no line feed in Content-Disposition')
    // The `"` inside the filename is replaced, leaving exactly the two wrappers.
    const quoteCount = (disposition.match(/"/g) ?? []).length
    assert.equal(quoteCount, 2, 'only the two quoting wrapper quotes remain')
    assert.match(disposition, /filename="foo_barx\.txt"/)
  })
})

/* ------------------------------------------------------------------ */
/* 3 + 4. /chat streaming + JSON/heartbeat deliver files             */
/* ------------------------------------------------------------------ */

describe('/chat delivers send_file_to_user files', () => {
  test('streaming: a turn calling send_file_to_user emits a file SSE event before [DONE]', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore({ 'projects/eo-self/uploads/1-report.png': 'pngdata' })
    injectBlobStoreForTesting(blob)
    const encoder = new TextEncoder()
    let fetchCalls = 0
    mock.method(globalThis, 'fetch', async () => {
      fetchCalls += 1
      const stream = (chunks: unknown[]) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`))
            controller.enqueue(encoder.encode('data: [DONE]\n\n'))
            controller.close()
          },
        })
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      if (fetchCalls === 1) {
        // Round 1: the agent asks to deliver the file.
        return stream([
          {
            choices: [{
              delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'send_file_to_user', arguments: JSON.stringify({ key: 'uploads/1-report.png' }) } }] },
            }],
          },
        ])
      }
      // Round 2: the final answer in words.
      return stream([
        { choices: [{ delta: { content: '图已发给你。' } }] },
      ])
    })

    const res = await chatOnRequest(makeContext({ store, env: gatewayEnv() as Env, body: { message: '发图' } }))
    assert.equal(res.status, 200)
    const bodyText = await res.text()
    assert.ok(bodyText.includes('"type":"file"'))
    assert.ok(bodyText.includes('"key":"uploads/1-report.png"'))
    assert.ok(bodyText.includes('"name":"1-report.png"'))
    assert.ok(bodyText.includes('"mime":"image/png"'))
    assert.ok(bodyText.includes('"size":7'))
    assert.ok(bodyText.includes('"/file?key=uploads%2F1-report.png"'))
    // The file event is emitted before [DONE].
    assert.ok(bodyText.indexOf('"type":"file"') < bodyText.indexOf('data: [DONE]'))
  })

  test('streaming: the file SSE event carries the description the agent wrote (P2-3)', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore({ 'projects/eo-self/uploads/1-report.png': 'pngdata' })
    injectBlobStoreForTesting(blob)
    const encoder = new TextEncoder()
    let fetchCalls = 0
    mock.method(globalThis, 'fetch', async () => {
      fetchCalls += 1
      const stream = (chunks: unknown[]) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`))
            controller.enqueue(encoder.encode('data: [DONE]\n\n'))
            controller.close()
          },
        })
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      if (fetchCalls === 1) {
        return stream([
          {
            choices: [{
              delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'send_file_to_user', arguments: JSON.stringify({ key: 'uploads/1-report.png', description: '报告在这' }) } }] },
            }],
          },
        ])
      }
      return stream([{ choices: [{ delta: { content: '发给你了。' } }] }])
    })

    const res = await chatOnRequest(makeContext({ store, env: gatewayEnv() as Env, body: { message: '发报告' } }))
    assert.equal(res.status, 200)
    const bodyText = await res.text()
    assert.ok(bodyText.includes('"type":"file"'))
    assert.ok(bodyText.includes('"description":"报告在这"'))
  })

  test('non-streaming (stream:false): the JSON result carries a files field', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore({ 'projects/eo-self/uploads/2-data.csv': 'a,b\n1,2' })
    injectBlobStoreForTesting(blob)
    let calls = 0
    mock.method(globalThis, 'fetch', async () => {
      calls += 1
      // Round 1: the agent asks to deliver the file; Round 2: the final words.
      return new Response(
        JSON.stringify(calls === 1
          ? llmToolCallResponse('send_file_to_user', { key: 'uploads/2-data.csv' })
          : llmTextResponse('csv 发给你了。')),
        { status: 200 },
      )
    })

    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { message: '发csv', stream: false },
    }))
    assert.equal(res.status, 200)
    const body = (await res.json()) as { ok: boolean; files?: Array<Record<string, unknown>> }
    assert.equal(body.ok, true)
    assert.ok(body.files, 'a files field is present')
    assert.equal(body.files?.length, 1)
    const file = body.files?.[0] as Record<string, unknown>
    assert.equal(file.key, 'uploads/2-data.csv')
    assert.equal(file.name, '2-data.csv')
    assert.equal(file.mime, 'application/octet-stream')
    assert.equal(file.size, 'a,b\n1,2'.length)
  })

  test('non-streaming (stream:false): the files JSON field carries the description (P2-3)', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore({ 'projects/eo-self/uploads/2-data.csv': 'a,b\n1,2' })
    injectBlobStoreForTesting(blob)
    let calls = 0
    mock.method(globalThis, 'fetch', async () => {
      calls += 1
      return new Response(
        JSON.stringify(calls === 1
          ? llmToolCallResponse('send_file_to_user', { key: 'uploads/2-data.csv', description: 'CSV 数据表' })
          : llmTextResponse('csv 发给你了。')),
        { status: 200 },
      )
    })

    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { message: '发csv', stream: false },
    }))
    assert.equal(res.status, 200)
    const body = (await res.json()) as { ok: boolean; files?: Array<Record<string, unknown>> }
    assert.equal(body.ok, true)
    assert.equal(body.files?.[0]?.description, 'CSV 数据表')
  })

  test('heartbeat source: the JSON result carries a files field', async () => {
    const store = selfStateStore()
    const blob = makeMockBlobStore({ 'projects/eo-self/uploads/3-heartbeat.md': 'awake' })
    injectBlobStoreForTesting(blob)
    let calls = 0
    mock.method(globalThis, 'fetch', async () => {
      calls += 1
      return new Response(
        JSON.stringify(calls === 1
          ? llmToolCallResponse('send_file_to_user', { key: 'uploads/3-heartbeat.md' })
          : llmTextResponse('已把文件发给你。')),
        { status: 200 },
      )
    })

    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { message: '[system: heartbeat]', source: 'heartbeat' },
    }))
    assert.equal(res.status, 200)
    const body = (await res.json()) as { ok: boolean; files?: Array<Record<string, unknown>> }
    assert.equal(body.ok, true)
    assert.ok(body.files, 'heartbeat JSON carries a files field')
    assert.equal(body.files?.[0]?.key, 'uploads/3-heartbeat.md')
  })

  test('runChat returns files when a tool delivered one', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore({ 'projects/eo-self/uploads/4-note.txt': 'hi' })
    injectBlobStoreForTesting(blob)
    let calls = 0
    mock.method(globalThis, 'fetch', async () => {
      calls += 1
      return new Response(
        JSON.stringify(calls === 1
          ? llmToolCallResponse('send_file_to_user', { key: 'uploads/4-note.txt' })
          : llmTextResponse('文件发你了。')),
        { status: 200 },
      )
    })

    const result = await runChat(makeContext({ store, env: gatewayEnv() as Env }), { message: '发个文件' })
    assert.ok(result.files, 'runChat surfaces delivered files')
    assert.equal(result.files?.[0]?.key, 'uploads/4-note.txt')
    assert.equal(result.files?.[0]?.mime, 'application/octet-stream')
  })
})
