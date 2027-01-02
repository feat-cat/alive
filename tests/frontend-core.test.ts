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
import { afterEach, describe, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { onRequest as chatOnRequest } from '../agents/chat.ts'
import { injectBlobStoreForTesting } from '../agents/_blob-tools.ts'
import type { Env } from '../agents/_shared.ts'
import { gatewayEnv, makeContext, makeMockBlobStore, makeMockStore } from './_helpers.ts'

const require = createRequire(import.meta.url)
const __dirname = path.dirname(fileURLToPath(import.meta.url))

// Load the browser bundle once; it must not touch the DOM when there is none.
// The JS bundle is plain browser code outside the TS scope; cast its module and
// the global it sets so strict typing passes without dragging it into tsconfig.
// @ts-ignore - plain browser JS side effect: sets globalThis.ALIVE_CORE
await import('../public/web/app.js')
const core = (globalThis as unknown as { ALIVE_CORE: unknown }).ALIVE_CORE as AliveCore

interface InlineToken {
  t: string
  v?: string
  url?: string
  children?: InlineToken[]
}

interface MarkdownBlock {
  type: string
  level?: number
  lang?: string
  code?: string
  items?: Array<{ type: string; children?: InlineToken[] }>
  blocks?: MarkdownBlock[]
  children?: InlineToken[]
  ordered?: boolean
}

interface AliveCore {
  parseSSE: (text: string) => Array<Record<string, unknown>>
  parseSSELine: (raw: string) => Record<string, unknown>
  parseSSEChunk: (text: string) => Array<{ data: string }>
  splitSSEEvents: (text: string) => { events: string[]; remainder: string }
  generateConversationId: () => string
  classifyMime: (name: string, type: string) => 'image' | 'file'
  deliveredFileFromKey: (key: unknown) => { key: string; name: string; mime: string }
  buildRequestBody: (
    text: string,
    attachments: Array<Record<string, unknown>>,
    toDataUrl?: (att: Record<string, unknown>) => Promise<string>,
    svgToPng?: (
      att: Record<string, unknown>,
      read?: (att: Record<string, unknown>) => Promise<string>,
      preloadedDataUrl?: string,
    ) => Promise<string>,
  ) => Promise<{ message: string; images?: string[]; files?: Array<{ name: string; type: string; data: string }> }>
  isSvgAttachment: (att: Record<string, unknown>) => boolean
  svgToPngDataUrl: (
    att: Record<string, unknown>,
    read?: (att: Record<string, unknown>) => Promise<string>,
    preloadedDataUrl?: string,
  ) => Promise<string>
  dataUrlByteLength: (dataUrl: string) => number
  fitRasterSize: (w: number, h: number, maxEdge?: number, maxArea?: number) => { w: number; h: number }
  planHistoryOps: (messages: Array<Record<string, unknown>>, settings?: Record<string, unknown>) => HistoryOp[]
  safeHref: (url: string) => string | null
  parseInline: (src: string) => InlineToken[]
  markdownToBlocks: (md: string) => MarkdownBlock[]
}

interface HistoryOp {
  op: 'system' | 'user' | 'assistant' | 'tool-group'
  kind?: string
  content?: string
  reasoning?: string
  tools?: Array<Record<string, unknown>>
}

/** Minimal history row factory for planHistoryOps tests. */
function row(role: string, content: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { role, content, ...extra }
}

function toolRow(toolName: string, turn?: number): Record<string, unknown> {
  return {
    role: 'assistant',
    kind: 'tool',
    content: `工具调用 ${toolName} 参数={}`,
    metadata: { kind: 'tool', toolName },
    ...(turn === undefined ? {} : { turn }),
  }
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
    assert.equal(c.classifyMime('pic.jpg', 'image/jpeg;base64'), 'image')
    assert.equal(c.classifyMime('vector.svg', 'image/svg+xml'), 'file')
    assert.equal(c.classifyMime('vector.svg', ''), 'file')
    assert.equal(c.classifyMime('report.md', 'text/markdown'), 'file')
    assert.equal(c.classifyMime('data.txt', 'application/octet-stream'), 'file')
  })

  test('deliveredFileFromKey infers name and mime for images', async () => {
    const c = await core
    assert.equal(typeof c.deliveredFileFromKey, 'function')
    // 图片：去掉 basename 的时间戳前缀，mime 按扩展名推断。
    assert.deepEqual(c.deliveredFileFromKey('uploads/123-foo.png'), { key: 'uploads/123-foo.png', name: 'foo.png', mime: 'image/png' })
    assert.equal(c.deliveredFileFromKey('uploads/99-photo.jpg').mime, 'image/jpeg')
    assert.equal(c.deliveredFileFromKey('uploads/7-photo.jpeg').mime, 'image/jpeg')
    assert.equal(c.deliveredFileFromKey('uploads/1-photo.gif').mime, 'image/gif')
    assert.equal(c.deliveredFileFromKey('uploads/2-photo.webp').mime, 'image/webp')
  })

  test('deliveredFileFromKey falls back to octet-stream and keeps special-char keys', async () => {
    const c = await core
    // 其它扩展名 → application/octet-stream。
    assert.deepEqual(c.deliveredFileFromKey('uploads/5-report.pdf'), { key: 'uploads/5-report.pdf', name: 'report.pdf', mime: 'application/octet-stream' })
    // 无时间戳前缀时原样保留 basename。
    assert.equal(c.deliveredFileFromKey('uploads/foo.png').name, 'foo.png')
    // 特殊字符 key：仅推断，不做编码；name/mime 仍稳定。
    assert.equal(c.deliveredFileFromKey('a b/c?.txt').name, 'c?.txt')
    assert.equal(c.deliveredFileFromKey('a b/c?.txt').mime, 'application/octet-stream')
    // 空 / 非字符串 key 不抛错。
    assert.deepEqual(c.deliveredFileFromKey(''), { key: '', name: '', mime: 'application/octet-stream' })
    assert.equal(c.deliveredFileFromKey(null).key, '')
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

  test('buildRequestBody maps images → images[] + files[] and files → files[], using the injected reader', async () => {
    const c = await core
    const atts = [
      { kind: 'image', url: 'blob:x', name: 'a.png', type: 'image/png' },
      { kind: 'file', url: 'blob:y', name: 'note.md', type: 'text/markdown' },
      { kind: 'image', dataUrl: 'data:image/png;base64,AAAA', name: 'b.png', type: 'image/png' },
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
      // Raster images are also stored to blob so they persist for later reads.
      { name: 'a.png', type: 'image/png', data: 'data:image/png;base64,IMG' },
      { name: 'note.md', type: 'text/markdown', data: 'data:text/markdown;base64,MD' },
      { name: 'b.png', type: 'image/png', data: 'data:image/png;base64,AAAA' },
      { name: 'no-url', type: '', data: 'data:text/plain;base64,AAAA' },
    ])
  })

  test('buildRequestBody rasterizes SVG → files[] + images[], while plain files stay files[]-only', async () => {
    const c = await core
    const atts = [
      // SVG：type 判定，走 files[]，栅格化被降级为空 → 不进 images[]（node 无 Image/canvas）。
      { kind: 'file', url: 'blob:svg1', name: 'vector.svg', type: 'image/svg+xml' },
      // SVG：仅靠文件名 `.svg` 判定。
      { kind: 'file', url: 'blob:svg2', name: 'diagram.svg', type: '' },
      // 普通文件不受影响。
      { kind: 'file', url: 'blob:md', name: 'note.md', type: 'text/markdown' },
    ]
    const body = await c.buildRequestBody('svg', atts, async (att) => {
      if (att.url === 'blob:svg1') return 'data:image/svg+xml;base64,SVGA'
      if (att.url === 'blob:svg2') return 'data:image/svg+xml;base64,SVGB'
      if (att.url === 'blob:md') return 'data:text/markdown;base64,MD'
      return ''
    })
    assert.deepEqual(body.files, [
      { name: 'vector.svg', type: 'image/svg+xml', data: 'data:image/svg+xml;base64,SVGA' },
      { name: 'diagram.svg', type: 'image/svg+xml', data: 'data:image/svg+xml;base64,SVGB' },
      { name: 'note.md', type: 'text/markdown', data: 'data:text/markdown;base64,MD' },
    ])
    // node 无浏览器 API → svgToPngDataUrl 静默降级为空串，images[] 不出现。
    assert.equal(body.images, undefined)
  })

  test('buildRequestBody pushes SVG raster (images[]) when an injected svgToPng yields a PNG', async () => {
    const c = await core
    const atts = [
      { kind: 'file', url: 'blob:svg', name: 'logo.svg', type: 'image/svg+xml' },
      { kind: 'file', url: 'blob:md', name: 'note.md', type: 'text/markdown' },
    ]
    const svgToPng = async () => 'data:image/png;base64,PNGDATA'
    const body = await c.buildRequestBody(
      'svg',
      atts,
      async (att) => {
        if (att.url === 'blob:svg') return 'data:image/svg+xml;base64,SVGA'
        if (att.url === 'blob:md') return 'data:text/markdown;base64,MD'
        return ''
      },
      svgToPng,
    )
    assert.deepEqual(body.files, [
      { name: 'logo.svg', type: 'image/svg+xml', data: 'data:image/svg+xml;base64,SVGA' },
      { name: 'note.md', type: 'text/markdown', data: 'data:text/markdown;base64,MD' },
    ])
    assert.deepEqual(body.images, ['data:image/png;base64,PNGDATA'])
  })

  test('svgToPngDataUrl degrades safely in node (no Image/canvas) instead of throwing', async () => {
    const c = await core
    const att = { kind: 'file', name: 'x.svg', type: 'image/svg+xml', url: 'blob:s' }
    const png = await c.svgToPngDataUrl(att, async () => 'data:image/svg+xml;base64,SVGA')
    assert.equal(png, '')
  })

  test('isSvgAttachment detects SVG by mime or extension (case-insensitive, charset-tolerant)', async () => {
    const c = await core
    assert.equal(c.isSvgAttachment({ type: 'image/svg+xml' }), true)
    assert.equal(c.isSvgAttachment({ type: 'image/svg+xml;charset=utf-8' }), true)
    assert.equal(c.isSvgAttachment({ type: 'IMAGE/SVG+XML' }), true)
    assert.equal(c.isSvgAttachment({ name: 'logo.svg' }), true)
    assert.equal(c.isSvgAttachment({ name: 'LOGO.SVG' }), true)
    assert.equal(c.isSvgAttachment({ blob: { name: 'path/to/icon.svg' } }), true)
    assert.equal(c.isSvgAttachment({ name: 'logo.png', type: 'image/png' }), false)
    assert.equal(c.isSvgAttachment({ name: 'doc.pdf', type: 'application/pdf' }), false)
    assert.equal(c.isSvgAttachment({}), false)
  })
})

describe('ALIVE_CORE buildRequestBody / svg raster limits (P0-2, P1-1, P1-2)', () => {
  test('P0-2: file attachments with url:null + retained blob are read (SVG → files[] + raster images[], plain file → files[])', async () => {
    const c = await core
    const atts = [
      // Real shape produced by addFiles: only raster images get an object URL.
      { kind: 'file', url: null, blob: { name: 'a.svg', type: 'image/svg+xml' }, name: 'a.svg', type: 'image/svg+xml' },
      { kind: 'file', url: null, blob: { name: 'b.txt', type: 'text/plain' }, name: 'b.txt', type: 'text/plain' },
    ]
    const reads: string[] = []
    const body = await c.buildRequestBody(
      'hi',
      atts,
      async (att) => {
        reads.push(String(att.name))
        if (att.name === 'a.svg') return 'data:image/svg+xml;base64,SVGA'
        return 'data:text/plain;base64,QQ=='
      },
      async () => 'data:image/png;base64,PNG',
    )
    assert.deepEqual(reads, ['a.svg', 'b.txt'], 'every attachment is read exactly once')
    assert.deepEqual(body.files, [
      { name: 'a.svg', type: 'image/svg+xml', data: 'data:image/svg+xml;base64,SVGA' },
      { name: 'b.txt', type: 'text/plain', data: 'data:text/plain;base64,QQ==' },
    ])
    assert.deepEqual(body.images, ['data:image/png;base64,PNG'])
  })

  test('P2: the SVG blob is not read twice — the already-read dataUrl is handed to the rasterizer', async () => {
    const c = await core
    let reads = 0
    let seenPreloaded = ''
    const atts = [{ kind: 'file', url: null, blob: { name: 'a.svg' }, name: 'a.svg', type: 'image/svg+xml' }]
    const body = await c.buildRequestBody(
      'hi',
      atts,
      async () => {
        reads += 1
        return 'data:image/svg+xml;base64,SVGA'
      },
      async (_att, _read, preloaded) => {
        seenPreloaded = String(preloaded || '')
        return 'data:image/png;base64,PNG'
      },
    )
    assert.equal(reads, 1)
    assert.equal(seenPreloaded, 'data:image/svg+xml;base64,SVGA')
    assert.deepEqual(body.images, ['data:image/png;base64,PNG'])
  })

  test('P1-1: fitRasterSize caps a huge SVG (20000×20000) to the edge/area budget and never upscales', async () => {
    const c = await core
    const huge = c.fitRasterSize(20000, 20000)
    assert.ok(Math.max(huge.w, huge.h) <= 1568, 'long edge capped at 1568')
    assert.ok(huge.w * huge.h <= 4_000_000, 'total pixels capped at 4e6')
    assert.equal(huge.w, huge.h, 'aspect ratio preserved for a square')
    const wide = c.fitRasterSize(4000, 1000)
    assert.equal(Math.max(wide.w, wide.h), 1568)
    assert.ok(Math.abs(wide.w / wide.h - 4) < 0.01)
    // Small images are left alone (no upscale).
    assert.deepEqual(c.fitRasterSize(100, 50), { w: 100, h: 50 })
    // Invalid dimensions fall back to a safe default.
    assert.deepEqual(c.fitRasterSize(0, 0), { w: 512, h: 512 })
  })

  test('P1-2: dataUrlByteLength approximates decoded bytes and oversized images are dropped from the request', async () => {
    const c = await core
    assert.equal(c.dataUrlByteLength('data:image/png;base64,AAAA'), 3)
    assert.equal(c.dataUrlByteLength('data:text/plain;base64,QQ=='), 1)
    assert.equal(c.dataUrlByteLength(''), 0)
    // An image over the server's 4MB cap is skipped rather than failing the whole request.
    const big = `data:image/png;base64,${'A'.repeat(5_600_000)}`
    const body = await c.buildRequestBody(
      'hi',
      [{ kind: 'image', url: 'blob:x', name: 'huge.png', type: 'image/png' }],
      async () => big,
    )
    assert.equal(body.images, undefined)
    assert.equal(body.files, undefined)
  })

  test('P1-2: a rasterizer PNG over 4MB is not pushed into images[]', async () => {
    const c = await core
    const hugePng = `data:image/png;base64,${'A'.repeat(5_600_000)}`
    const body = await c.buildRequestBody(
      'hi',
      [{ kind: 'file', url: null, blob: { name: 'a.svg' }, name: 'a.svg', type: 'image/svg+xml' }],
      async () => 'data:image/svg+xml;base64,SVGA',
      async () => hugePng,
    )
    assert.equal(body.images, undefined, 'oversized raster is dropped')
    assert.equal(body.files?.length, 1, 'the original SVG still ships as a file')
  })

  test('svgToPngDataUrl accepts a preloaded dataUrl without reading again', async () => {
    const c = await core
    let reads = 0
    const png = await c.svgToPngDataUrl(
      { kind: 'file', name: 'x.svg', type: 'image/svg+xml', url: null, blob: { name: 'x.svg' } },
      async () => {
        reads += 1
        return 'data:image/svg+xml;base64,SVGA'
      },
      'data:image/svg+xml;base64,SVGA',
    )
    assert.equal(png, '')
    assert.equal(reads, 0)
  })
})

describe('ALIVE_CORE planHistoryOps (P1-3, P1-4)', () => {
  test('P1-3: a heartbeat turn with tools but no reply flushes as a standalone group before the next user row', async () => {
    const c = await core
    const messages = [
      row('user', '心跳', { kind: 'heartbeat' }),
      toolRow('blob_write'),
      row('user', '你好'),
      row('assistant', '你好呀', { turn: 1 }),
    ]
    const ops = c.planHistoryOps(messages, { heartbeat: true, tools: true })
    assert.deepEqual(ops.map((o) => o.op), ['system', 'tool-group', 'user', 'assistant'])
    assert.equal(ops[1].tools?.length, 1)
    assert.equal(ops[3].tools?.length, 0, 'the heartbeat tool never leaks into the next user bubble')
  })

  test('P1-3: with heartbeat display off, heartbeat tools are discarded (not shown, not attached)', async () => {
    const c = await core
    const messages = [
      row('user', '问', { turn: 1 }),
      row('assistant', '答', { turn: 1 }),
      row('user', '心跳', { kind: 'heartbeat' }),
      toolRow('blob_write'),
      row('user', '你好'),
      row('assistant', '你好呀', { turn: 1 }),
    ]
    const ops = c.planHistoryOps(messages, { heartbeat: false, tools: true })
    assert.deepEqual(ops.map((o) => o.op), ['user', 'assistant', 'user', 'assistant'])
    assert.equal(ops[1].tools?.length, 0)
    assert.equal(ops[3].tools?.length, 0)
  })

  test('P1-4: a pure tool turn does not reuse the previous request\'s turn=1 bubble', async () => {
    const c = await core
    // Request 1: user + assistant(turn 1).
    // Request 2: pure tool turn (tools tagged turn 1, no assistant row).
    // Request 3: user + assistant(turn 1) — its own turn counter restarts at 1.
    const messages = [
      row('user', 'q1', { turn: 1 }),
      row('assistant', 'a1', { turn: 1 }),
      row('user', 'q2', { turn: 1 }),
      toolRow('blob_read', 1),
      row('user', 'q3', { turn: 1 }),
      row('assistant', 'a3', { turn: 1 }),
    ]
    const ops = c.planHistoryOps(messages, { heartbeat: true, tools: true })
    assert.deepEqual(ops.map((o) => o.op), ['user', 'assistant', 'user', 'tool-group', 'user', 'assistant'])
    assert.equal(ops[1].tools?.length, 0, 'a1 must not receive request 2\'s tool')
    assert.equal(ops[3].tools?.length, 1, 'the orphan tool flushes before q3')
    assert.equal(ops[5].tools?.length, 0, 'a3 must not receive request 2\'s tool')
  })

  test('same-request tools (turn tagged) attach to that turn\'s assistant bubble', async () => {
    const c = await core
    const messages = [
      row('user', 'q', { turn: 1 }),
      toolRow('blob_read', 1),
      row('assistant', 'a', { turn: 1 }),
    ]
    const ops = c.planHistoryOps(messages, { heartbeat: true, tools: true })
    assert.deepEqual(ops.map((o) => o.op), ['user', 'assistant'])
    assert.equal(ops[1].tools?.length, 1)
  })

  test('multiple orphan tools aggregate into ONE standalone group (tail fallback)', async () => {
    const c = await core
    const messages = [row('user', 'q', { turn: 1 }), toolRow('a', 1), toolRow('b', 1)]
    const ops = c.planHistoryOps(messages, { heartbeat: true, tools: true })
    assert.deepEqual(ops.map((o) => o.op), ['user', 'tool-group'])
    assert.equal(ops[1].tools?.length, 2)
  })

  test('heartbeat reply is suppressed when heartbeat display is off, but kept when on', async () => {
    const c = await core
    const messages = [
      row('user', '心跳', { kind: 'heartbeat' }),
      toolRow('blob_write'),
      { role: 'assistant', content: '心跳回复', metadata: { logKind: 'heartbeat' } },
    ]
    const off = c.planHistoryOps(messages, { heartbeat: false, tools: true })
    assert.deepEqual(off, [])
    const on = c.planHistoryOps(messages, { heartbeat: true, tools: true })
    assert.deepEqual(on.map((o) => o.op), ['system', 'assistant'])
    assert.equal(on[1].tools?.length, 1, 'heartbeat tools attach to the heartbeat reply bubble')
  })
})

describe('buildRequestBody → POST /chat integration (P0-1 regression)', () => {
  afterEach(() => {
    mock.restoreAll()
    injectBlobStoreForTesting(null)
  })

  test('a frontend-shaped body with images[] and files[] both filled is accepted with 200', async () => {
    const c = await core
    const store = makeMockStore()
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    mock.method(globalThis, 'fetch', async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }))
    // A raster image (images[] + files[]) and an SVG file (files[]; the raster
    // step degrades to '' in node, so it contributes files[] only here).
    const body = await c.buildRequestBody(
      '看图',
      [
        { kind: 'image', url: 'blob:x', name: 'a.png', type: 'image/png' },
        { kind: 'file', url: null, blob: { name: 'a.svg' }, name: 'a.svg', type: 'image/svg+xml' },
      ],
      async (att) => (att.kind === 'image' ? 'data:image/png;base64,AAAA' : 'data:image/svg+xml;base64,PHN2Zz4='),
    )
    assert.deepEqual(body.images, ['data:image/png;base64,AAAA'])
    assert.equal(body.files?.length, 2)
    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { ...body, stream: false },
    }))
    assert.equal(res.status, 200)
    const uploadKeys = [...blob.blobMap.keys()].filter((k) => k.includes('/uploads/'))
    assert.equal(uploadKeys.length, 2)
  })
})

describe('ALIVE_CORE safe markdown parser (issue #2)', () => {
  test('safeHref blocks dangerous schemes but allows safe ones', async () => {
    const c = await core
    assert.equal(c.safeHref('https://example.com/a'), 'https://example.com/a')
    assert.equal(c.safeHref('http://x.dev'), 'http://x.dev')
    assert.equal(c.safeHref('mailto:a@b.co'), 'mailto:a@b.co')
    assert.equal(c.safeHref('#frag'), '#frag')
    assert.equal(c.safeHref('/rel/path'), '/rel/path')
    // 危险协议必须拦截（返回 null → 渲染成纯文本，绝不可点击）。
    assert.equal(c.safeHref('javascript:alert(1)'), null)
    assert.equal(c.safeHref('JaVaScRiPt:alert(1)'), null)
    assert.equal(c.safeHref('data:text/html,<script>'), null)
    assert.equal(c.safeHref('vbscript:x'), null)
    assert.equal(c.safeHref(''), null)
  })

  test('markdownToBlocks parses bold/italic/inline-code/link inline tokens', async () => {
    const c = await core
    const blocks = c.markdownToBlocks('hello **bold** *em* `code` [link](https://x.dev)')
    assert.equal(blocks.length, 1)
    assert.equal(blocks[0].type, 'paragraph')
    const kids = blocks[0].children as InlineToken[]
    const kinds = kids.map((t) => t.t)
    assert.deepEqual(kinds, ['text', 'strong', 'text', 'em', 'text', 'code', 'text', 'link'])
    const link = kids.find((t) => t.t === 'link')
    assert.equal(link?.url, 'https://x.dev')
    const strong = kids.find((t) => t.t === 'strong')
    assert.equal((strong?.children?.[0] as InlineToken)?.v, 'bold')
  })

  test('markdownToBlocks parses headings, code fences, lists, quote, hr', async () => {
    const c = await core
    const md = '## Title\n\n```js\nconst a = 1\n```\n\n- one\n- two\n\n1. first\n2. second\n\n> quoted\n\n---'
    const blocks = c.markdownToBlocks(md)
    const types = blocks.map((b) => b.type)
    assert.deepEqual(types, ['heading', 'code', 'list', 'list', 'blockquote', 'hr'])
    assert.equal(blocks[0].level, 2)
    assert.equal((blocks[1] as MarkdownBlock).code, 'const a = 1')
    assert.equal(blocks[1].lang, 'js')
    assert.equal((blocks[2] as MarkdownBlock).ordered, false)
    assert.equal((blocks[3] as MarkdownBlock).ordered, true)
    assert.equal(blocks[4].blocks?.[0]?.type, 'paragraph')
  })

  test('javascript link is parsed and always rejected by safeHref', async () => {
    const c = await core
    const blocks = c.markdownToBlocks('[x](javascript:alert(1))')
    const link = blocks[0].children?.find((t) => t.t === 'link') as InlineToken | undefined
    assert.ok(link, 'link token should be parsed')
    // 无论解析到的是否带尾部括号，只要以危险 scheme 开头就必须被拦截。
    assert.ok(String(link.url).toLowerCase().startsWith('javascript:'))
    assert.equal(c.safeHref(link!.url!), null)
  })
})
