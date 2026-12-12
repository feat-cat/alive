/**
 * Tests for the DND (免打扰) feature:
 *  - `dnd_set` / `dnd_clear` / `dnd_get` tool logic and window semantics
 *    (default full-block, 12h cap, expiresAt validation),
 *  - source classification from the request body (`sourceFromBody`, plan B),
 *  - `/chat` gate: a blocked source is persisted but NOT answered (no LLM),
 *  - turn-active / queue keys moved into the `_internal/` zone.
 *
 * Blob is injected with an in-memory store; the AI gateway fetch is mocked so
 * the "answered" path (non-blocked) still produces a reply.
 */
import { afterEach, beforeEach, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mock } from 'node:test'
import { injectBlobStoreForTesting } from '../agents/_blob-tools.ts'
import { onRequest as chatOnRequest, runChat } from '../agents/chat.ts'
import { setLlmRetryForTesting } from '../agents/_llm.ts'
import {
  applyDndClear,
  applyDndGet,
  applyDndSet,
  DND_BLOB_KEY,
  DND_MAX_SECONDS,
  isSourceBlocked,
  normalizeBlocked,
  resolveDndExpiry,
  resolveRequestSource,
  sourceFromBody,
} from '../agents/_dnd.ts'
import { readInternalText, writeInternalText } from '../agents/_internal.ts'
import { activeTurnBlobKey, queueBlobKey } from '../agents/_memory.ts'
import { SELF_ID, type Env } from '../agents/_shared.ts'
import {
  gatewayEnv,
  makeContext,
  makeMockBlobStore,
  makeMockStore,
  type MockBlobStore,
} from './_helpers.ts'

/** Instant retries: retries still happen but never sleep. */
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

/** Mock the blocking AI gateway and expose how many LLM fetches happened. */
function mockGateway(...payloads: unknown[]): { calls: number } {
  let index = 0
  const counter = { calls: 0 }
  mock.method(globalThis, 'fetch', async () => {
    counter.calls += 1
    const payload = payloads[Math.min(index, payloads.length - 1)]
    index += 1
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })
  return counter
}

/** Seed an active DND window that blocks the given sources (future expiry). */
function seedDnd(blob: MockBlobStore, blocked: string[], expiresInMs = 60 * 60 * 1000): void {
  blob.blobMap.set(DND_BLOB_KEY, JSON.stringify({ expiresAt: Date.now() + expiresInMs, blocked }))
}

/* ------------------------------------------------------------------ */
/* Pure helpers                                                        */
/* ------------------------------------------------------------------ */

describe('normalizeBlocked', () => {
  test('missing / non-array falls back to the full default (all three)', () => {
    assert.deepEqual(normalizeBlocked(undefined), ['user', 'heartbeat', 'timer'])
    assert.deepEqual(normalizeBlocked('user'), ['user', 'heartbeat', 'timer'])
    assert.deepEqual(normalizeBlocked({}), ['user', 'heartbeat', 'timer'])
  })
  test('an empty array also means full block', () => {
    assert.deepEqual(normalizeBlocked([]), ['user', 'heartbeat', 'timer'])
  })
  test('filters unknown names and de-duplicates', () => {
    assert.deepEqual(normalizeBlocked(['user', 'timer', 'bogus', 'user']), ['user', 'timer'])
    assert.deepEqual(normalizeBlocked(['heartbeat']), ['heartbeat'])
  })
})

describe('resolveDndExpiry', () => {
  const now = 1_000_000_000_000

  test('durationSeconds wins over expiresAt and clamps to 12h', () => {
    assert.equal(resolveDndExpiry({ durationSeconds: 60, expiresAt: '2999-01-01T00:00:00Z' }, now), now + 60_000)
    assert.equal(resolveDndExpiry({ durationSeconds: DND_MAX_SECONDS * 10 }, now), now + DND_MAX_SECONDS * 1000)
  })
  test('expiresAt ISO in the future is accepted (clamped to the cap)', () => {
    assert.equal(resolveDndExpiry({ expiresAt: new Date(now + 5 * 60 * 1000).toISOString() }, now), now + 5 * 60 * 1000)
    assert.equal(resolveDndExpiry({ expiresAt: new Date(now + DND_MAX_SECONDS * 10 * 1000).toISOString() }, now), now + DND_MAX_SECONDS * 1000)
  })
  test('expiresAt in the past or unparseable is rejected', () => {
    assert.equal(resolveDndExpiry({ expiresAt: new Date(now - 1000).toISOString() }, now), null)
    assert.equal(resolveDndExpiry({ expiresAt: 'not-a-date' }, now), null)
  })
  test('no duration / no expiresAt defaults to 12h', () => {
    assert.equal(resolveDndExpiry({}, now), now + DND_MAX_SECONDS * 1000)
  })
})

describe('sourceFromBody (plan B: body.source only)', () => {
  test('timer and heartbeat map directly', () => {
    assert.equal(sourceFromBody({ source: 'timer' }), 'timer')
    assert.equal(sourceFromBody({ source: 'heartbeat' }), 'heartbeat')
  })
  test('missing / other / non-object defaults to user', () => {
    assert.equal(sourceFromBody({}), 'user')
    assert.equal(sourceFromBody({ source: 'unknown' }), 'user')
    assert.equal(sourceFromBody('garbage'), 'user')
    assert.equal(sourceFromBody(undefined), 'user')
  })
  test('message prefixes are NOT parsed (plan A is dead)', () => {
    assert.equal(sourceFromBody({ message: '[system: timer] 提醒', source: 'user' }), 'user')
    assert.equal(sourceFromBody({ message: '[system: timer] 提醒' }), 'user')
  })
})

describe('resolveRequestSource (S-1 source trust model)', () => {
  test('no ALIVE_SOURCE_TOKEN configured: body source is trusted (legacy/dev)', () => {
    const context = makeContext({ env: {} })
    assert.equal(resolveRequestSource(context, { source: 'heartbeat' }), 'heartbeat')
    assert.equal(resolveRequestSource(context, { source: 'timer' }), 'timer')
    assert.equal(resolveRequestSource(context, { source: 'user' }), 'user')
  })
  test('token configured + correct x-source-token header: source admitted', () => {
    const context = makeContext({
      env: { ALIVE_SOURCE_TOKEN: 'shhh' },
      headers: { 'x-source-token': 'shhh' },
    })
    assert.equal(resolveRequestSource(context, { source: 'heartbeat' }), 'heartbeat')
    assert.equal(resolveRequestSource(context, { source: 'timer' }), 'timer')
    assert.equal(resolveRequestSource(context, { source: 'user' }), 'user')
  })
  test('token configured + missing/wrong header: downgraded to user', () => {
    const noHeader = makeContext({ env: { ALIVE_SOURCE_TOKEN: 'shhh' } })
    assert.equal(resolveRequestSource(noHeader, { source: 'heartbeat' }), 'user')
    assert.equal(resolveRequestSource(noHeader, { source: 'timer' }), 'user')

    const wrongHeader = makeContext({ env: { ALIVE_SOURCE_TOKEN: 'shhh' }, headers: { 'x-source-token': 'nope' } })
    assert.equal(resolveRequestSource(wrongHeader, { source: 'heartbeat' }), 'user')
    assert.equal(resolveRequestSource(wrongHeader, { source: 'timer' }), 'user')
  })
  test('header match is exact (case-sensitive) and header names are case-insensitive', () => {
    const context = makeContext({ env: { ALIVE_SOURCE_TOKEN: 'shhh' }, headers: { 'X-Source-Token': 'shhh' } })
    assert.equal(resolveRequestSource(context, { source: 'timer' }), 'timer')
    const upper = makeContext({ env: { ALIVE_SOURCE_TOKEN: 'shhh' }, headers: { 'x-source-token': 'SHHH' } })
    assert.equal(resolveRequestSource(upper, { source: 'timer' }), 'user')
  })
  test('user source passes through regardless of the token', () => {
    const context = makeContext({ env: { ALIVE_SOURCE_TOKEN: 'shhh' } })
    assert.equal(resolveRequestSource(context, { source: 'user' }), 'user')
    assert.equal(resolveRequestSource(context, { message: 'hi' }), 'user')
  })
})

/* ------------------------------------------------------------------ */
/* dnd_set / dnd_get / dnd_clear                                      */
/* ------------------------------------------------------------------ */

describe('dnd tools', () => {
  test('dnd_set defaults to a full 12h block and persists to _internal/dnd.json', async () => {
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const context = makeContext({})

    const result = await applyDndSet(context, {}, Date.now())

    assert.equal(result.isError, undefined)
    assert.match(result.content, /免打扰已开启/)
    const raw = blob.blobMap.get(DND_BLOB_KEY)
    assert.ok(raw)
    const state = JSON.parse(raw) as { expiresAt: number; blocked: string[] }
    assert.ok(state.expiresAt > Date.now())
    assert.deepEqual(state.blocked, ['user', 'heartbeat', 'timer'])
  })

  test('dnd_set with blocked + durationSeconds stores exactly those sources', async () => {
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const context = makeContext({})

    const result = await applyDndSet(context, { blocked: ['timer'], durationSeconds: 600, reason: '专注工作' }, Date.now())

    assert.equal(result.isError, undefined)
    const state = JSON.parse(blob.blobMap.get(DND_BLOB_KEY) as string) as {
      expiresAt: number
      blocked: string[]
      reason: string
    }
    assert.deepEqual(state.blocked, ['timer'])
    assert.equal(state.reason, '专注工作')
    assert.ok(Math.abs(state.expiresAt - (Date.now() + 600_000)) < 2000)
  })

  test('dnd_set rejects an expiresAt in the past', async () => {
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const result = await applyDndSet(makeContext({}), { expiresAt: new Date(Date.now() - 1000).toISOString() }, Date.now())
    assert.equal(result.isError, true)
    assert.match(result.content, /未来/)
    assert.equal(blob.blobMap.has(DND_BLOB_KEY), false)
  })

  test('dnd_get reports the active window and masks an expired one as none', async () => {
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const context = makeContext({})

    // No window.
    assert.match((await applyDndGet(context)).content, /当前无免打扰/)

    // Active window.
    seedDnd(blob, ['timer', 'user'], 5 * 60 * 1000)
    const active = await applyDndGet(context)
    assert.match(active.content, /免打扰进行中/)
    assert.match(active.content, /timer/)

    // Expired window reads as none.
    seedDnd(blob, ['timer'], -1000)
    assert.match((await applyDndGet(context)).content, /当前无免打扰/)
  })

  test('dnd_clear removes _internal/dnd.json', async () => {
    const blob = makeMockBlobStore()
    seedDnd(blob, ['user'])
    injectBlobStoreForTesting(blob)
    const result = await applyDndClear(makeContext({}))
    assert.match(result.content, /免打扰已关闭/)
    assert.equal(blob.blobMap.has(DND_BLOB_KEY), false)
  })

  test('isSourceBlocked consults the active window only', async () => {
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const context = makeContext({})

    seedDnd(blob, ['timer'])
    assert.equal(await isSourceBlocked(context, 'timer'), true)
    assert.equal(await isSourceBlocked(context, 'user'), false)
    assert.equal(await isSourceBlocked(context, 'heartbeat'), false)

    seedDnd(blob, ['timer'], -1000) // expired
    assert.equal(await isSourceBlocked(context, 'timer'), false)
  })
})

/* ------------------------------------------------------------------ */
/* /chat gate: blocked sources are swallowed into context              */
/* ------------------------------------------------------------------ */

describe('/chat DND gate', () => {
  test('a blocked timer message is persisted but never answered', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore()
    seedDnd(blob, ['timer'])
    injectBlobStoreForTesting(blob)
    const gateway = mockGateway(llmTextResponse('不应出现'))

    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { message: '[system: timer] 提醒你喝水', source: 'timer' },
    }))

    assert.equal(res.status, 200)
    const body = await res.json() as Record<string, unknown>
    assert.equal(body.ok, true)
    assert.equal(body.dnd, 'blocked')
    assert.equal(body.source, 'timer')
    // No LLM call at all.
    assert.equal(gateway.calls, 0)
    // The message entered the store as a user row (next turn will handle it).
    const users = store.messageLog.filter((m) => m.role === 'user')
    assert.equal(users.length, 1)
    assert.equal(users[0]?.content, '[system: timer] 提醒你喝水')
    assert.equal((users[0]?.metadata as Record<string, unknown>)?.source, 'timer')
    assert.equal((users[0]?.metadata as Record<string, unknown>)?.dndBlocked, true)
  })

  test('S-1: with ALIVE_SOURCE_TOKEN, a missing token header downgrades spoofed heartbeat to user', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore()
    seedDnd(blob, ['heartbeat', 'user', 'timer']) // full block
    injectBlobStoreForTesting(blob)
    const gateway = mockGateway(llmTextResponse('在的'))

    // Spoofed heartbeat with NO x-source-token → downgraded to user → blocked
    // by the full-block DND (persisted, no LLM, no runHeartbeat).
    const res = await chatOnRequest(makeContext({
      store,
      env: { ...gatewayEnv(), ALIVE_SOURCE_TOKEN: 'shhh' } as Env,
      body: { message: '[system: heartbeat] 唤醒', source: 'heartbeat' },
    }))

    assert.equal(res.status, 200)
    const body = await res.json() as Record<string, unknown>
    assert.equal(body.dnd, 'blocked')
    assert.equal(body.source, 'user', 'spoofed heartbeat must downgrade to user')
    assert.equal(gateway.calls, 0, 'no LLM call (blocked) and no heartbeat turn')
  })

  test('S-1: with ALIVE_SOURCE_TOKEN, a valid x-source-token admits the heartbeat', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore()
    seedDnd(blob, ['timer']) // heartbeat NOT blocked
    injectBlobStoreForTesting(blob)
    // Heartbeat path calls the gateway internally; stub a text-only reply.
    const gateway = mockGateway(llmTextResponse('heartbeat done'))

    const res = await chatOnRequest(makeContext({
      store,
      env: { ...gatewayEnv(), ALIVE_SOURCE_TOKEN: 'shhh' } as Env,
      headers: { 'x-source-token': 'shhh' },
      body: { message: '[system: heartbeat] 唤醒', source: 'heartbeat' },
    }))

    assert.equal(res.status, 200)
    const body = await res.json() as Record<string, unknown>
    assert.ok(body.text !== undefined, 'a heartbeat turn ran (text present)')
    assert.notEqual(body.dnd, 'blocked')
  })

  test('S-1: without ALIVE_SOURCE_TOKEN the body source is trusted (legacy/dev)', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore()
    seedDnd(blob, ['timer']) // heartbeat NOT blocked
    injectBlobStoreForTesting(blob)
    const gateway = mockGateway(llmTextResponse('heartbeat done'))

    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { message: '[system: heartbeat] 唤醒', source: 'heartbeat' },
    }))

    assert.equal(res.status, 200)
    const body = await res.json() as Record<string, unknown>
    assert.ok(body.text !== undefined, 'a heartbeat turn ran without the token (legacy)')
    assert.notEqual(body.dnd, 'blocked')
  })

  test('M-3: a blocked message is persisted with kind=dnd-blocked (not user)', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore()
    seedDnd(blob, ['timer'])
    injectBlobStoreForTesting(blob)
    const gateway = mockGateway(llmTextResponse('不应出现'))

    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { message: '[system: timer] 提醒你喝水', source: 'timer' },
    }))
    assert.equal(res.status, 200)

    const row = store.messageLog.find((m) => m.role === 'user')
    assert.ok(row)
    assert.equal((row.metadata as Record<string, unknown>)?.kind, 'dnd-blocked')
    // chatlog archive label carries the same kind.
    const raw = blob.blobMap.get('chatlog/' + new Date().toISOString().slice(0, 10) + '.jsonl') ?? ''
    assert.ok(raw.includes('"kind":"dnd-blocked"'), 'chatlog record uses kind=dnd-blocked')
  })

  test('M-3: a blocked message is NOT a merge candidate for the next user turn', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore()
    seedDnd(blob, ['timer'])
    injectBlobStoreForTesting(blob)
    const gateway = mockGateway(llmTextResponse('不应出现'))

    // Block a timer message (persists as dnd-blocked).
    await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { message: '[system: timer] 提醒', source: 'timer' },
    }))
    // Clear DND and send a REAL user message; it must get its own turn (not
    // merge with the blocked row).
    seedDnd(blob, []) // no blocked sources
    const gateway2 = mockGateway(llmTextResponse('在的'))
    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { message: '在吗', stream: false },
    }))
    assert.equal(res.status, 200)
    assert.equal(gateway2.calls, 1)
    // Both user rows exist: the blocked one and the real one.
    const userRows = store.messageLog.filter((m) => m.role === 'user')
    assert.equal(userRows.length, 2)
    assert.ok(userRows.some((m) => (m.metadata as Record<string, unknown>)?.kind === 'dnd-blocked'))
  })

  test('a blocked user message (full block) is also swallowed', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore()
    seedDnd(blob, ['user', 'heartbeat', 'timer'])
    injectBlobStoreForTesting(blob)
    const gateway = mockGateway(llmTextResponse('不应出现'))

    const res = await chatOnRequest(makeContext({ store, env: gatewayEnv() as Env, body: { message: '别理我' } }))

    assert.equal(res.status, 200)
    const body = await res.json() as Record<string, unknown>
    assert.equal(body.dnd, 'blocked')
    assert.equal(body.source, 'user')
    assert.equal(gateway.calls, 0)
    assert.equal(store.messageLog.filter((m) => m.role === 'user').length, 1)
  })

  test('an unblocked user message still answers normally', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore()
    seedDnd(blob, ['timer']) // only timer blocked
    injectBlobStoreForTesting(blob)
    const gateway = mockGateway(llmTextResponse('在的'))

    const result = await runChat(makeContext({ store, env: gatewayEnv() as Env }), { message: '在吗' })

    assert.equal(result.reply, '在的')
    assert.equal(gateway.calls, 1)
  })

  test('JSON mode with an unblocked source answers normally', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore()
    seedDnd(blob, ['timer'])
    injectBlobStoreForTesting(blob)
    const gateway = mockGateway(llmTextResponse('好'))

    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { message: '你好', stream: false },
    }))

    assert.equal(res.status, 200)
    assert.equal(gateway.calls, 1)
  })
})

/* ------------------------------------------------------------------ */
/* turn-active / queue keys live under _internal/                      */
/* ------------------------------------------------------------------ */

describe('runtime keys moved into _internal/', () => {
  test('activeTurnBlobKey / queueBlobKey use the reserved prefix', () => {
    assert.ok(activeTurnBlobKey(SELF_ID).startsWith('_internal/'))
    assert.ok(queueBlobKey(SELF_ID).startsWith('_internal/'))
    assert.ok(!activeTurnBlobKey(SELF_ID).startsWith('memory/'))
    assert.ok(!queueBlobKey(SELF_ID).startsWith('memory/'))
  })

  test('internal helpers read/write/delete _internal/ keys directly', async () => {
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const context = makeContext({})

    assert.equal(await readInternalText(context, activeTurnBlobKey(SELF_ID)), null)
    await writeInternalText(context, activeTurnBlobKey(SELF_ID), JSON.stringify({ startedAt: 1, expiresAt: 2 }))
    assert.equal(blob.blobMap.get(activeTurnBlobKey(SELF_ID)), JSON.stringify({ startedAt: 1, expiresAt: 2 }))
    assert.equal(await readInternalText(context, activeTurnBlobKey(SELF_ID)), JSON.stringify({ startedAt: 1, expiresAt: 2 }))
    await writeInternalText(context, activeTurnBlobKey(SELF_ID), 'x') // replace
    assert.equal(blob.blobMap.get(activeTurnBlobKey(SELF_ID)), 'x')
  })
})
