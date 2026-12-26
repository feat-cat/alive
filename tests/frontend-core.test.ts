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
await import('../public/app.js')
const core = (globalThis as unknown as { ALIVE_CORE: unknown }).ALIVE_CORE as AliveCore

interface AliveCore {
  parseSSE: (text: string) => Array<Record<string, unknown>>
  parseSSELine: (raw: string) => Record<string, unknown>
  parseSSEChunk: (text: string) => Array<{ data: string }>
  generateConversationId: () => string
  classifyMime: (name: string, type: string) => 'image' | 'file'
}

describe('edgeone.json agents.timeout', () => {
  test('is bumped to 1800 so long chat turns are not cut short', () => {
    const raw = readFileSync(path.join(__dirname, '..', 'edgeone.json'), 'utf8')
    const cfg = JSON.parse(raw) as {
      agents: { timeout?: number; sandbox?: { timeout?: number } }
    }
    assert.equal(cfg.agents?.timeout, 1800, 'agents.timeout must be 1800 (30 min)')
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
})
