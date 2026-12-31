/**
 * Frontend-facing config + pure-core tests.
 *
 * The web UI itself (public/app.js) is browser code and can't run in node:test,
 * but:
 *   1. the pure parsing/formatting helpers are exposed as `globalThis.ALIVE_CORE`
 *      so we can exercise the SSE decoder and data-URL conversion logic, and
 *   2. edgeone.json must carry the extended 1800s agent timeout so a long chat
 *      turn (up to 30 minutes, ALIVE_TURN_TIMEOUT_MS=0) isn't cut off by the
 *      platform before the frontend has a chance to render it.
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const __dirname = path.dirname(fileURLToPath(import.meta.url))

// Load the browser bundle once; it must not touch the DOM when there is none.
// The JS bundle is plain browser code outside the TS scope; cast its module and
// the global it sets so strict typing passes without dragging it into tsconfig.
// @ts-ignore - plain browser JS side effect: sets globalThis.ALIVE_CORE
await import('../public/web/app.js')
const core = (globalThis as unknown as { ALIVE_CORE: unknown }).ALIVE_CORE as AliveCore

interface AliveCore {
  parseSSE: (text: string) => Array<Record<string, unknown>>
  parseSSELine: (raw: string) => Record<string, unknown>
  parseSSEChunk: (text: string) => Array<{ data: string }>
  splitSSEEvents: (text: string) => { events: string[]; remainder: string }
  generateConversationId: () => string
  classifyMime: (name: string, type: string) => 'image' | 'file'
  buildRequestBody: (
    text: string,
    attachments: Array<Record<string, unknown>>,
    toDataUrl?: (att: Record<string, unknown>) => Promise<string>,
  ) => Promise<{ message: string; images?: string[]; files?: Array<{ name: string; type: string; data: string }> }>
}

describe('edgeone.json agents.timeout', () => {
  test('is bumped to 1800 so long chat turns are not cut short', () => {
    const raw = readFileSync(path.join(__dirname, '..', 'edgeone.json'), 'utf8')
    const cfg = JSON.parse(raw) as {
      agents: { timeout?: number; sandbox?: { timeout?: number } }
    }
    assert.ok(
      (cfg.agents?.timeout ?? 0) >= 1800,
      'agents.timeout must be at least 1800s (30 min) so long chat turns are not cut short',
    )
  })
})

describe('ALIVE_CORE (public/app.js pure helpers)', () => {
  test('is exposed and importable without a DOM', async () => {
    const c = await core
    assert.ok(c, 'globalThis.ALIVE_CORE should be set by public/app.js')
    assert.equal(typeof c.parseSSE, 'function')
    assert.equal(typeof c.parseSSELine, 'function')
    assert.equal(typeof c.generateConversationId, 'function')
  })

  test('parseSSELine decodes [DONE] and JSON events', async () => {
    const c = await core
    assert.deepEqual(c.parseSSELine('[DONE]'), { done: true })
    const ev = c.parseSSELine('{"type":"ai_response","content":"你好","streamed":true}')
    assert.equal(ev.done, false)
    assert.equal(ev.type, 'ai_response')
    assert.equal(ev.content, '你好')
    assert.equal(ev.streamed, true)
  })

  test('parseSSELine treats malformed payloads as { type:"malformed" }', async () => {
    const c = await core
    const bad = c.parseSSELine('not-json{')
    assert.equal(bad.done, false)
    assert.equal(bad.type, 'malformed')
  })

  test('parseSSE splits a multi-event stream, ignoring comment/empty lines', async () => {
    const c = await core
    const sse =
      ': keep-alive\n\n' +
      'data: {"type":"reasoning_delta","content":"先思考"}\n\n' +
      'data: {"type":"ai_response","content":"hi","streamed":true}\n\n' +
      'data: {"type":"file","key":"a.png","name":"a.png","mime":"image/png","size":3,"url":"/file?key=a.png"}\n\n' +
      'data: [DONE]\n\n'
    const events = c.parseSSE(sse)
    assert.equal(events.length, 4)
    assert.equal(events[0].type, 'reasoning_delta')
    assert.equal(events[0].content, '先思考')
    assert.equal(events[1].type, 'ai_response')
    assert.equal(events[2].type, 'file')
    assert.equal(events[2].name, 'a.png')
    assert.equal(events[3].done, true)
  })

  test('parseSSEChunk joins multi-line data values with no trailing space', async () => {
    const c = await core
    // A single SSE event whose data spans two `data:` lines (server JSON is
    // minified, but a defensive join is required).
    const events = c.parseSSEChunk('data: {"a":1,\ndata: "b"}\n\n')
    assert.equal(events.length, 1)
    assert.equal(events[0].data, '{"a":1,"b"}')
  })

  test('generateConversationId yields a valid, unique alive conversation id', async () => {
    const c = await core
    const a = c.generateConversationId()
    const b = c.generateConversationId()
    assert.match(a, /^[0-9a-zA-Z-_.]{6,36}$/)
    assert.notEqual(a, b)
    assert.ok(a.startsWith('conv_'))
  })

  test('classifyMime tells images from files by mime/extension', async () => {
    const c = await core
    assert.equal(c.classifyMime('photo.png', 'image/png'), 'image')
    assert.equal(c.classifyMime('clip.png', ''), 'image')
    assert.equal(c.classifyMime('report.md', 'text/markdown'), 'file')
    assert.equal(c.classifyMime('data.txt', 'application/octet-stream'), 'file')
  })

  test('parseSSEChunk handles CRLF (\r\n\r\n) event separators', async () => {
    const c = await core
    const events = c.parseSSEChunk(
      'data: {"type":"reasoning_delta","content":"先思考"}\r\n\r\n' +
      'data: {"type":"ai_response","content":"hi","streamed":true}\r\n\r\n' +
      'data: [DONE]\r\n\r\n',
    )
    assert.equal(events.length, 3)
    assert.equal(events[0].data, '{"type":"reasoning_delta","content":"先思考"}')
    assert.equal(events[1].data, '{"type":"ai_response","content":"hi","streamed":true}')
    assert.equal(events[2].data, '[DONE]')
  })

  test('parseSSEChunk does not split an event whose data content contains \n\n (P1-3)', async () => {
    const c = await core
    // 事件 data 值里含实际换行（跨 data 行，含空行）：不能被当成事件边界切错块。
    const events = c.parseSSEChunk(
      'data: {"type":"ai_response","content":"第一行\n\n第二行","streamed":true}\n\n' +
      'data: {"type":"file","name":"a.png"}\n\n',
    )
    assert.equal(events.length, 2)
    // 多行 data 值拼接成一个事件；内容中的空行作为 data 续行保留。
    assert.ok(events[0].data.includes('第一行'))
    assert.ok(events[0].data.includes('第二行'))
    assert.equal(events[1].data, '{"type":"file","name":"a.png"}')
  })

  test('parseSSE decodes a mixed reasoning_delta + ai_response stream in order', async () => {
    const c = await core
    const sse =
      'data: {"type":"reasoning_delta","content":"想一"}\n\n' +
      'data: {"type":"reasoning_delta","content":"想二"}\n\n' +
      'data: {"type":"ai_response","content":"回答"}\n\n' +
      'data: [DONE]\n\n'
    const events = c.parseSSE(sse)
    assert.equal(events.length, 4)
    assert.deepEqual(events[0], { done: false, type: 'reasoning_delta', content: '想一' })
    assert.deepEqual(events[1], { done: false, type: 'reasoning_delta', content: '想二' })
    assert.deepEqual(events[2], { done: false, type: 'ai_response', content: '回答' })
    assert.deepEqual(events[3], { done: true })
  })

  test('splitSSEEvents isolates complete events and leaves the partial tail as remainder', async () => {
    const c = await core
    // 完整事件 + 半截事件：半截应留在 remainder，等下一块拼齐。
    const split = c.splitSSEEvents(
      'data: {"type":"ai_response","content":"a"}\n\ndata: {"type":"ai_response","c',
    )
    assert.equal(split.events.length, 1)
    assert.ok(split.remainder.includes('data: {"type":"ai_response","c'))
    // 拼上剩余后能完整解析。
    const joined = c.splitSSEEvents(split.remainder + 'ontent":"b"}\n\n')
    assert.equal(joined.events.length, 1)
    assert.ok(joined.events[0].includes('ontent":"b"'))
  })

  test('parseSSEChunk recovers after a malformed event between valid ones', async () => {
    const c = await core
    const events = c.parseSSEChunk(
      'data: {"type":"ai_response","content":"ok"}\n\n' +
      'data: not-json{\n\n' +
      'data: {"type":"file","name":"b.png"}\n\n',
    )
    assert.equal(events.length, 3)
    assert.equal(events[0].data, '{"type":"ai_response","content":"ok"}')
    assert.equal(events[1].data, 'not-json{')
    assert.equal(events[2].data, '{"type":"file","name":"b.png"}')
  })

  test('buildRequestBody maps images → images[] and files → files[], using the injected reader', async () => {
    const c = await core
    const atts = [
      { kind: 'image', url: 'blob:x', name: 'a.png', type: 'image/png' },
      { kind: 'file', url: 'blob:y', name: 'note.md', type: 'text/markdown' },
      { kind: 'image', dataUrl: 'data:image/png;base64,AAAA' },
      { kind: 'file', dataUrl: 'data:text/plain;base64,AAAA', name: 'no-url', type: '' },
      { kind: 'file', url: null, name: 'skip-me', type: '' },
    ]
    const body = await c.buildRequestBody('hi', atts, async (att) => {
      if (att.url === 'blob:x') return 'data:image/png;base64,IMG'
      if (att.url === 'blob:y') return 'data:text/markdown;base64,MD'
      return ''
    })
    assert.equal(body.message, 'hi')
    assert.deepEqual(body.images, [
      'data:image/png;base64,IMG',
      'data:image/png;base64,AAAA',
    ])
    assert.deepEqual(body.files, [
      { name: 'note.md', type: 'text/markdown', data: 'data:text/markdown;base64,MD' },
      { name: 'no-url', type: '', data: 'data:text/plain;base64,AAAA' },
    ])
  })
})
