/**
 * End-to-end endpoint tests for chat/stop (the remaining routable endpoints;
 * heartbeat has its own test file and think/dream/play endpoints were removed
 * with the free-form heartbeat redesign).
 *
 * A mock `MakersContext` (store + env) drives each handler while
 * `globalThis.fetch` is mocked to simulate the AI Gateway. All mocks are
 * restored in `afterEach`.
 */
import { beforeEach, afterEach, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mock } from 'node:test'
import { onRequest as chatOnRequest, runChat } from '../agents/chat.ts'
import { onRequest as stopOnRequest, runStop } from '../agents/stop.ts'
import { CHAT_TIMEOUT_MESSAGE, errorResponse, SELF_ID, type Env } from '../agents/_shared.ts'
import { setLlmRetryForTesting } from '../agents/_llm.ts'
import { injectBlobStoreForTesting } from '../agents/_blob-tools.ts'
import { dateKey } from '../agents/_memory.ts'
import { SELF_STATE_KEY, getState, type AgentState } from '../agents/_state.ts'
import { gatewayEnv, makeContext, makeMockBlobStore, makeMockStore } from './_helpers.ts'

/** Instant retries: retries still happen but never sleep. */
const INSTANT_RETRY = { maxRetries: 3, backoffMs: [0, 0, 0] as const }

beforeEach(() => {
  setLlmRetryForTesting(INSTANT_RETRY)
})

function llmTextResponse(content: string): unknown {
  return { choices: [{ message: { content } }] }
}

/** Mock the AI gateway and expose how many LLM fetches actually happened. */
function mockGateway(...payloads: unknown[]): { calls: number } {
  let index = 0
  const counter = { calls: 0 }
  mock.method(globalThis, 'fetch', async (input: unknown) => {
    if (String(input).startsWith('https://api.anysearch.com')) return anySearchResults()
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

/**
 * Canned AnySearch `/v1/search` response. web_search is the only tool that
 * fires this request; tests route it out of the gateway mock so tool rounds
 * still produce a valid result without counting as an LLM call.
 */
function anySearchResults(): Response {
  return new Response(
    JSON.stringify({
      data: {
        results: [{ title: 'Mock Result', url: 'https://example.com', content: 'mock search result' }],
        metadata: { total_results: 1 },
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

/**
 * True when a mocked fetch call is the web_search tool's AnySearch request.
 * The gateway mocks below must short-circuit these (returning `anySearchResults`)
 * so they never consume a gateway payload, increment `fetchCalls`, or leak a
 * `{ query, max_results }` body into the `bodies` capture used by assertions.
 */
function isAnySearchCall(input: unknown): boolean {
  return String(input).startsWith('https://api.anysearch.com')
}

afterEach(() => {
  mock.restoreAll()
  injectBlobStoreForTesting(null)
  setLlmRetryForTesting(null)
})

describe('POST /chat', () => {
  test('main path: appends user + assistant messages and returns a reply', async () => {
    const store = makeMockStore()
    mockGateway(llmTextResponse('你好呀，有什么可以帮你？'))

    const result = await runChat(makeContext({ store, env: gatewayEnv() as Env }), {
      message: '你好',
    })

    assert.equal(result.reply, '你好呀，有什么可以帮你？')
    assert.equal(result.conversationId, SELF_ID)
    assert.equal(store.messageLog.at(-2)?.role, 'user')
    assert.equal(store.messageLog.at(-1)?.role, 'assistant')
  })

  test('user chat updates lastActivityAt in the agent state (feeds heartbeat "time since last activity")', async () => {
    const store = makeMockStore({
      [SELF_ID]: { [SELF_STATE_KEY]: { lastActivityAt: 12345, created: 1 } },
    })
    mockGateway(llmTextResponse('在的。'))
    const before = Date.now()

    await runChat(makeContext({ store, env: gatewayEnv() as Env }), { message: '在吗' })

    const state = await getState(makeContext({ store }), SELF_ID)
    assert.ok(state.lastActivityAt >= before, `expected lastActivityAt >= ${before}, got ${state.lastActivityAt}`)
    assert.equal(state.created, 1) // created is preserved by updateState
    const persisted = store.stateMap.get(SELF_ID)?.get(SELF_STATE_KEY) as AgentState
    assert.ok(persisted.lastActivityAt >= before)
  })

  test('user chat still succeeds when the state store throws (best-effort update)', async () => {
    const store = makeMockStore()
    // A store whose state.get/set throw: the chat path must not fail.
    const brokenState = {
      get: async () => {
        throw new Error('kv down')
      },
      set: async () => {
        throw new Error('kv down')
      },
      delete: async () => {
        throw new Error('kv down')
      },
    }
    store.state = brokenState as unknown as typeof store.state
    mockGateway(llmTextResponse('还在。'))

    const result = await runChat(makeContext({ store, env: gatewayEnv() as Env }), { message: '你好' })

    assert.equal(result.reply, '还在。')
  })

  test('messages passed to the LLM are a standard array with independent history entries', async () => {
    const store = makeMockStore()
    store.addMessage(SELF_ID, { role: 'assistant', content: '早先的回复', metadata: { logKind: 'heartbeat' } })
    store.addMessage(SELF_ID, { role: 'user', content: '早先的提问', metadata: {} })
    const bodies: Array<Record<string, unknown>> = []
    mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return new Response(JSON.stringify(llmTextResponse('好的。')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    // stream:false forces the JSON path so the request body can be inspected
    // directly (the streaming path lazily fetches only when the response body
    // is drained).
    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { message: '今天做什么？', stream: false },
    }))

    assert.equal(res.status, 200)
    assert.ok(bodies.length >= 1)
    const messages = (bodies[0] as { messages: Array<{ role: string; content: string }> }).messages
    assert.ok(Array.isArray(messages))
    // Independent role entries — NOT a single clamped user text block.
    assert.ok(messages.some((message) => message.role === 'system'))
    assert.ok(messages.some((message) => message.role === 'assistant' && message.content === '早先的回复'))
    assert.ok(messages.some((message) => message.role === 'user' && message.content === '早先的提问'))
    assert.ok(messages.some((message) => message.role === 'user' && message.content === '今天做什么？'))
    // Exactly one system message, always at index 0 (heartbeat/compact history
    // never injects another system row).
    const systemMessages = messages.filter((message) => message.role === 'system')
    assert.equal(systemMessages.length, 1)
    assert.equal(messages[0]?.role, 'system')
    const system = messages[0]?.content ?? ''
    assert.match(system, /\[system: …\]/)
    assert.match(system, /automatic heartbeat/)
    assert.match(system, /a squeezed summary/)
    assert.match(system, /aren't from a user/)
    // The store gained the new user message + the assistant reply.
    assert.equal(store.messageLog.at(-1)?.role, 'assistant')
  })

  test('P0 regression: the current user message ALWAYS reaches the gateway body, even past the store read cap', async () => {
    // The real platform store caps `getMessages({ limit })` at 100 and THROWS
    // `MemoryValidationError` for a larger value. loadMessages used to pass
    // `limit: STORE_MESSAGE_LIMIT (10000)`, swallow the throw into `[]`, and
    // feed the model a system-only array — the user message never entered the
    // model context and it hallucinated an input. Now loadMessages reads the
    // NEWEST page inside the platform limit, so the just-persisted user message
    // (always the newest row) is guaranteed to be in the gateway request.
    const store = makeMockStore()
    for (let i = 0; i < 150; i += 1) {
      store.addMessage(SELF_ID, { role: 'assistant', content: `old-${i}`, metadata: { logKind: 'heartbeat' } })
    }
    const bodies: Array<Record<string, unknown>> = []
    mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return new Response(JSON.stringify(llmTextResponse('好的。')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { message: '今天做什么？', stream: false },
    }))

    assert.equal(res.status, 200)
    assert.ok(bodies.length >= 1)
    const messages = (bodies[0] as { messages: Array<{ role: string; content: string }> }).messages
    const freshUser = messages.filter((message) => message.role === 'user' && message.content === '今天做什么？')
    assert.equal(freshUser.length, 1, 'the just-sent user message must be fed to the model')
    // The model sees the newest history within the platform read cap, never the
    // full 150-message dump and never an empty array.
    assert.ok(messages.some((message) => message.role === 'assistant' && message.content === 'old-149'))
    assert.ok(!messages.some((message) => message.role === 'assistant' && message.content === 'old-0'))
  })

  test('chat system message leads with the conversation-mode section, not heartbeat solitude', async () => {
    const store = makeMockStore()
    const bodies: Array<Record<string, unknown>> = []
    mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return new Response(JSON.stringify(llmTextResponse('好啊，你最近在忙什么？')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { message: '你可以问我一些想了解的问题', stream: false },
    }))

    assert.equal(res.status, 200)
    assert.ok(bodies.length >= 1)
    const messages = (bodies[0] as { messages: Array<{ role: string; content: string }> }).messages
    const system = messages[0]?.content ?? ''
    // A chat turn is explicitly framed as "someone is talking to you" — the
    // exact antidote to the heartbeat solitude narrative.
    assert.match(system, /someone's talking to you/)
    // The conversation-mode section frames the moment, explains the
    // [system: …]-marker history, and sets the shared tool budget.
    assert.match(system, /someone reached out/)
    assert.match(system, /waiting on you/)
    assert.match(system, /\[system: …\]/)
    assert.match(system, /No prefix = a real conversation/)
    // The tool budget is set generically (the number is left to the system /
    // ALIVE_MAX_TOOLS, not hard-coded as "4").
    assert.match(system, /Tool budget/)
    assert.doesNotMatch(system, /最多调用 4 个工具/)
    assert.match(system, /by the system/)
    assert.match(system, /save it all for the end/)
    // Ordering: wall-clock persona first, then the conversation-mode section,
    // then the [system: …]-marker history guidance.
    assert.ok(system.indexOf('现在是') < system.indexOf("someone's talking to you"))
    assert.ok(system.indexOf("someone's talking to you") < system.indexOf('[system: '))
  })

  test('chat registers the full tool set (blob + workspace + diary + chatlog + web_search)', async () => {
    const store = makeMockStore()
    const bodies: Array<Record<string, unknown>> = []
    mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return new Response(JSON.stringify(llmTextResponse('好的。')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { message: '你好', stream: false },
    }))

    assert.equal(res.status, 200)
    assert.ok(bodies.length >= 1)
    // The full heartbeat registry is sent, not just web_search — chat can both
    // talk and act (blob/diary/chatlog/workspace/search).
    const tools = (bodies[0] as { tools?: Array<{ function: { name: string } }> }).tools ?? []
    const names = tools.map((tool) => tool.function.name)
    assert.ok(names.includes('web_search'))
    assert.ok(names.includes('web_fetch'))
    assert.ok(names.includes('web_download'))
    assert.ok(names.includes('blob_read'))
    assert.ok(names.includes('blob_write'))
    assert.ok(names.includes('workspace_list'))
    assert.ok(names.includes('workspace_write'))
    assert.ok(names.includes('diary_append'))
    assert.ok(names.includes('diary_read'))
    assert.ok(names.includes('chatlog_search'))
    assert.ok(names.includes('chatlog_read'))
    assert.ok(names.length >= 10)
  })

  test('rejects an empty message', async () => {
    const store = makeMockStore()
    await assert.rejects(
      runChat(makeContext({ store }), { message: '   ' }),
      /message is required/,
    )
  })

  test('onRequest reads message from the request body', async () => {
    const store = makeMockStore()
    mockGateway(llmTextResponse('收到。'))
    const context = makeContext({ store, env: gatewayEnv() as Env, body: { message: '测试', stream: false } })
    const res = await chatOnRequest(context)
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') ?? '', /application\/json/)
    const body = (await res.json()) as { ok: boolean; reply: string }
    assert.equal(body.ok, true)
    assert.equal(body.reply, '收到。')
    // History is still written by the JSON path.
    assert.equal(store.messageLog.at(-1)?.role, 'assistant')
    assert.equal(store.messageLog.at(-1)?.content, '收到。')
  })

  test('streaming path: text deltas arrive as SSE ai_response events and history persists the full text', async () => {
    const store = makeMockStore()
    const encoder = new TextEncoder()
    const payloads = [
      { choices: [{ delta: { content: '你' } }] },
      { choices: [{ delta: { content: '好' } }] },
      { choices: [{ delta: { content: '呀' } }] },
    ]
    mock.method(globalThis, 'fetch', async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const payload of payloads) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`))
          }
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
          controller.close()
        },
      })
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })

    const res = await chatOnRequest(makeContext({ store, env: gatewayEnv() as Env, body: { message: '你好' } }))
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/)
    const bodyText = await res.text()
    assert.ok(bodyText.includes('data: [DONE]'))
    assert.ok(bodyText.includes('"type":"ai_response"'))
    assert.ok(bodyText.includes('"content":"你"'))
    assert.ok(bodyText.includes('"content":"好"'))
    assert.ok(bodyText.includes('"content":"呀"'))
    // A pure content stream must not fabricate reasoning_delta events.
    assert.ok(!bodyText.includes('"type":"reasoning_delta"'))
    // The client saw per-token deltas; history stored the accumulated reply.
    assert.equal(store.messageLog.at(-1)?.role, 'assistant')
    assert.equal(store.messageLog.at(-1)?.content, '你好呀')
  })

  test('streaming path: reasoning deltas arrive as reasoning_delta SSE events and are archived into the chatlog JSON record', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const encoder = new TextEncoder()
    const payloads = [
      { choices: [{ delta: { reasoning_content: '先' } }] },
      { choices: [{ delta: { reasoning_content: '思考' } }] },
      { choices: [{ delta: { content: '你好' } }] },
    ]
    mock.method(globalThis, 'fetch', async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const payload of payloads) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`))
          }
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
          controller.close()
        },
      })
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })

    const res = await chatOnRequest(makeContext({ store, env: gatewayEnv() as Env, body: { message: '你好' } }))
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/)
    const bodyText = await res.text()
    assert.ok(bodyText.includes('"type":"reasoning_delta"'))
    assert.ok(bodyText.includes('"content":"先"'))
    assert.ok(bodyText.includes('"content":"思考"'))
    assert.ok(bodyText.includes('"type":"ai_response"'))
    assert.ok(bodyText.includes('data: [DONE]'))
    // The store row stays concise — content only, no reasoning field.
    assert.equal(store.messageLog.at(-1)?.role, 'assistant')
    assert.equal(store.messageLog.at(-1)?.content, '你好')
    assert.equal(store.messageLog.at(-1)?.metadata?.reasoningContent, undefined)
    // The JSON chatlog record carries the full accumulated thinking.
    const assistantRecord = (blob.blobMap.get(`chatlog/${dateKey(new Date())}.jsonl`) ?? '')
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as { role: string; kind: string; content: string; reasoningContent?: string })
      .find((record) => record.kind === 'assistant')
    assert.ok(assistantRecord, 'assistant record is archived')
    assert.equal(assistantRecord?.content, '你好')
    assert.equal(assistantRecord?.reasoningContent, '先思考')
  })

  test('streaming path: reasoning is archived per-round with turn, not concatenated into one record', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const encoder = new TextEncoder()
    const toolArgs = JSON.stringify({ query: 'x' })
    let fetchCalls = 0
    mock.method(globalThis, 'fetch', async (input: unknown) => {
      if (isAnySearchCall(input)) return anySearchResults()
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
          { choices: [{ delta: { reasoning_content: '第一轮思考' } }] },
          { choices: [{ delta: { content: '好的，' } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'web_search', arguments: toolArgs } }] } }] },
        ])
      }
      return stream([
        { choices: [{ delta: { reasoning_content: '第二轮思考' } }] },
        { choices: [{ delta: { content: '查完了。' } }] },
      ])
    })

    const res = await chatOnRequest(makeContext({ store, env: gatewayEnv() as Env, body: { message: '查一下' } }))
    assert.equal(res.status, 200)
    await res.text()
    assert.equal(fetchCalls, 2)

    const assistantRecords = (blob.blobMap.get(`chatlog/${dateKey(new Date())}.jsonl`) ?? '')
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as { kind?: string; content: string; reasoningContent?: string; turn?: number })
      .filter((record) => record.kind === 'assistant' || record.reasoningContent)
    assert.equal(assistantRecords.length, 2, 'each round archives its own assistant record')
    assert.deepEqual(assistantRecords.map((record) => ({ content: record.content, reasoningContent: record.reasoningContent, turn: record.turn })), [
      { content: '好的，', reasoningContent: '第一轮思考', turn: 1 },
      { content: '好的，查完了。', reasoningContent: '第二轮思考', turn: 2 },
    ])
    // The tool record also carries the round it ran in.
    const toolRecord = (blob.blobMap.get(`chatlog/${dateKey(new Date())}.jsonl`) ?? '')
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as { kind?: string; turn?: number })
      .find((record) => record.kind === 'tool')
    assert.equal(toolRecord?.turn, 1)
    // The store still grows only the real tool rows + the one final reply.
    const toolRows = store.messageLog.filter((row) => row.role === 'assistant' && row.metadata?.kind === 'tool')
    assert.equal(toolRows.length, 1)
    assert.equal(store.messageLog.at(-1)?.role, 'assistant')
    assert.equal(store.messageLog.at(-1)?.content, '好的，查完了。')
  })

  test('JSON path (stream:false): assistant reasoning from the gateway is archived into the chatlog JSON record', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    mock.method(globalThis, 'fetch', async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: '非流式回复', reasoning_content: '非流式思考' } }] }),
        { status: 200 },
      ))

    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { message: '你好', stream: false },
    }))
    assert.equal(res.status, 200)
    const body = (await res.json()) as { ok: boolean; reply: string }
    assert.equal(body.reply, '非流式回复')
    // The store row stays concise; the JSON chatlog record carries the thinking.
    assert.equal(store.messageLog.at(-1)?.content, '非流式回复')
    assert.equal(store.messageLog.at(-1)?.metadata?.reasoningContent, undefined)
    const assistantRecord = (blob.blobMap.get(`chatlog/${dateKey(new Date())}.jsonl`) ?? '')
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as { kind: string; content: string; reasoningContent?: string })
      .find((record) => record.kind === 'assistant')
    assert.equal(assistantRecord?.content, '非流式回复')
    assert.equal(assistantRecord?.reasoningContent, '非流式思考')
  })

  test('JSON path (stream:false): per-round reasoning is archived with turn, not concatenated', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const toolArgs = JSON.stringify({ query: 'x' })
    let fetchCalls = 0
    mock.method(globalThis, 'fetch', async (input: unknown) => {
      if (isAnySearchCall(input)) return anySearchResults()
      fetchCalls += 1
      if (fetchCalls === 1) {
        return new Response(
          JSON.stringify({
            choices: [{
              message: {
                content: '我查一下。',
                reasoning_content: '第一轮思考',
                tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'web_search', arguments: toolArgs } }],
              },
            }],
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '结果是 7。', reasoning_content: '第二轮思考' } }] }),
        { status: 200 },
      )
    })

    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { message: '帮我算一下', stream: false },
    }))
    assert.equal(res.status, 200)
    const body = (await res.json()) as { ok: boolean; reply: string }
    assert.equal(body.reply, '我查一下。结果是 7。')
    assert.equal(fetchCalls, 2)

    const chatlog = (blob.blobMap.get(`chatlog/${dateKey(new Date())}.jsonl`) ?? '')
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as { kind?: string; content: string; reasoningContent?: string; turn?: number })
    // Two assistant thinking records: round 1's own thinking + round 2's own
    // thinking on the final answer — never concatenated into one.
    const thinking = chatlog.filter((record) => record.kind === 'assistant' && record.reasoningContent)
    assert.deepEqual(thinking.map((record) => ({ content: record.content, reasoningContent: record.reasoningContent, turn: record.turn })), [
      { content: '我查一下。', reasoningContent: '第一轮思考', turn: 1 },
      { content: '我查一下。结果是 7。', reasoningContent: '第二轮思考', turn: 2 },
    ])
    const tool = chatlog.find((record) => record.kind === 'tool')
    assert.equal(tool?.turn, 1)
    // The store still contains only the real tool row + the one final reply.
    const toolRows = store.messageLog.filter((row) => row.role === 'assistant' && row.metadata?.kind === 'tool')
    assert.equal(toolRows.length, 1)
    assert.equal(store.messageLog.at(-1)?.content, '我查一下。结果是 7。')
    assert.equal(store.messageLog.at(-1)?.metadata?.reasoningContent, undefined)
  })

  test('tool branch: tool_call/tool_result events stream in and the answer continues ai_response streamed:true', async () => {
    const store = makeMockStore()
    const encoder = new TextEncoder()
    // The gateway sends `arguments` as incremental chunks; slice the full JSON
    // string so no fragile literal with a closing brace trips the parser.
    const webArgs = JSON.stringify({ query: 'x' })
    const webPart1 = webArgs.slice(0, 10)
    const webPart2 = webArgs.slice(10)
    let fetchCalls = 0
    mock.method(globalThis, 'fetch', async (input: unknown) => {
      if (isAnySearchCall(input)) return anySearchResults()
      fetchCalls += 1
      if (fetchCalls === 1) {
        // Round 1: the model streams tool_calls deltas (arguments split across
        // chunks like a real gateway) then ends the stream.
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            const tool1 = { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'web_search', arguments: webPart1 } }] } }] }
            const tool2 = { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: webPart2 } }] } }] }
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(tool1)}\n\n`))
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(tool2)}\n\n`))
            controller.enqueue(encoder.encode('data: [DONE]\n\n'))
            controller.close()
          },
        })
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      // Round 2: the continuation turn streams the final answer — still
      // typewriter (`streamed:true`), NOT a one-shot degraded reply.
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: '我查完' } }] })}\n\n`))
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: '了，答案是 11。' } }] })}\n\n`))
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
          controller.close()
        },
      })
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })

    const res = await chatOnRequest(makeContext({ store, env: gatewayEnv() as Env, body: { message: '帮我查一下' } }))
    assert.equal(res.status, 200)
    const bodyText = await res.text()
    // Two streaming rounds happened, each with ai_response deltas.
    assert.ok(bodyText.includes('"type":"ai_response"'))
    assert.ok(bodyText.includes('"streamed":true'))
    assert.ok(bodyText.includes('"content":"我查完"'))
    assert.ok(bodyText.includes('"content":"了，答案是 11。'))
    // Tool progress is inserted as its own events between the streaming rounds.
    assert.ok(bodyText.includes('"type":"tool_call"'))
    assert.ok(bodyText.includes('"type":"tool_result"'))
    assert.ok(bodyText.includes('"name":"web_search"'))
    assert.ok(bodyText.includes('data: [DONE]'))
    assert.equal(fetchCalls, 2)
    // The tool record is persisted BEFORE the final assistant reply; history
    // stores the accumulated full answer.
    const toolRows = store.messageLog.filter((row) => row.role === 'assistant' && row.metadata?.kind === 'tool')
    assert.equal(toolRows.length, 1)
    assert.match(toolRows[0]?.content ?? '', /web_search/)
    assert.equal(store.messageLog.at(-1)?.role, 'assistant')
    assert.equal(store.messageLog.at(-1)?.content, '我查完了，答案是 11。')
  })

  test('tool rounds end in a forced-text final round: reply keeps intermediate prose and every tool round is recorded', async () => {
    const store = makeMockStore()
    const encoder = new TextEncoder()
    const toolArgs = JSON.stringify({ query: 'x' })
    const toolCallDelta = {
      choices: [{
        delta: {
          tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name: 'web_search', arguments: toolArgs } }],
        },
      }],
    }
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
    let fetchCalls = 0
    mock.method(globalThis, 'fetch', async (input: unknown) => {
      if (isAnySearchCall(input)) return anySearchResults()
      fetchCalls += 1
      // Round 1: half a sentence + a tool call. Round 2: half a sentence + a
      // tool call. Round 3: the model answers in WORDS — the final round has no
      // tools, so even a stub asking for one would be ignored.
      if (fetchCalls === 1) {
        return stream([
          { choices: [{ delta: { content: '好的，' } }] },
          toolCallDelta,
        ])
      }
      if (fetchCalls === 2) {
        return stream([
          { choices: [{ delta: { content: '我先查一下。' } }] },
          toolCallDelta,
        ])
      }
      return stream([
        { choices: [{ delta: { content: '查完了，答案是 11。' } }] },
      ])
    })

    const res = await chatOnRequest(makeContext({ store, env: gatewayEnv() as Env, body: { message: '查一下' } }))
    assert.equal(res.status, 200)
    const bodyText = await res.text()
    assert.equal(fetchCalls, 3) // two tool rounds + one forced-text final round
    // Intermediate round text is streamed to the client (typewriter).
    assert.ok(bodyText.includes('"content":"好的，"'))
    assert.ok(bodyText.includes('"content":"我先查一下。"'))
    assert.ok(bodyText.includes('"content":"查完了，答案是 11。"'))
    // The final round ended in words — no "（没有回复）" and no neutral note.
    assert.ok(!bodyText.includes('（没有回复）'))
    assert.ok(!bodyText.includes('（这一轮以工具调用结束，没有生成正文）'))
    assert.ok(bodyText.includes('data: [DONE]'))
    // History keeps round 1 + round 2 intermediate text plus round 3's answer;
    // only rounds 1-2 recorded a tool (the final round had none).
    const toolRows = store.messageLog.filter((row) => row.role === 'assistant' && row.metadata?.kind === 'tool')
    assert.equal(toolRows.length, 2)
    assert.equal(store.messageLog.at(-1)?.role, 'assistant')
    assert.equal(store.messageLog.at(-1)?.content, '好的，我先查一下。查完了，答案是 11。')
  })

  test('tool-only rounds with zero prose end in a forced-text final round: pure-text answer, no neutral note', async () => {
    const store = makeMockStore()
    const encoder = new TextEncoder()
    const toolArgs = JSON.stringify({ query: 'x' })
    const toolCallDelta = {
      choices: [{ delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name: 'web_search', arguments: toolArgs } }] } }],
    }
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
    let fetchCalls = 0
    mock.method(globalThis, 'fetch', async (input: unknown) => {
      if (isAnySearchCall(input)) return anySearchResults()
      fetchCalls += 1
      // Rounds 1-2: pure tool calls with zero prose. Round 3: the final round
      // withholds tools, so the model answers in words — no neutral note.
      if (fetchCalls <= 2) return stream([toolCallDelta])
      return stream([
        { choices: [{ delta: { content: '查完了。' } }] },
      ])
    })

    const res = await chatOnRequest(makeContext({ store, env: gatewayEnv() as Env, body: { message: '查一下' } }))
    assert.equal(res.status, 200)
    const bodyText = await res.text()
    assert.equal(fetchCalls, 3)
    assert.ok(bodyText.includes('data: [DONE]'))
    assert.ok(bodyText.includes('"content":"查完了。"'))
    // The forced-text final round replaces the old neutral note: the reply is
    // the model's actual words.
    assert.ok(!bodyText.includes('（没有回复）'))
    assert.ok(!bodyText.includes('（这一轮以工具调用结束，没有生成正文）'))
    assert.equal(store.messageLog.at(-1)?.role, 'assistant')
    assert.equal(store.messageLog.at(-1)?.content, '查完了。')
    const toolRows = store.messageLog.filter((row) => row.role === 'assistant' && row.metadata?.kind === 'tool')
    assert.equal(toolRows.length, 2)
  })

  test('mixed turn: round 1 tool_calls + half-sentence, round 2 no tools -> reply concatenates both rounds (middle text kept)', async () => {
    const store = makeMockStore()
    const encoder = new TextEncoder()
    const toolArgs = JSON.stringify({ query: 'x' })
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
    let fetchCalls = 0
    mock.method(globalThis, 'fetch', async (input: unknown) => {
      if (isAnySearchCall(input)) return anySearchResults()
      fetchCalls += 1
      if (fetchCalls === 1) {
        // Round 1: the model says half a sentence AND asks for a tool.
        return stream([
          { choices: [{ delta: { content: '好的，' } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'web_search', arguments: toolArgs } }] } }] },
        ])
      }
      // Round 2: the final answer, no more tools — the turn ends naturally.
      return stream([
        { choices: [{ delta: { content: '查完了，答案是 42。' } }] },
      ])
    })

    const res = await chatOnRequest(makeContext({ store, env: gatewayEnv() as Env, body: { message: '查一下' } }))
    assert.equal(res.status, 200)
    const bodyText = await res.text()
    assert.equal(fetchCalls, 2)
    assert.ok(bodyText.includes('"content":"好的，"'))
    assert.ok(bodyText.includes('"content":"查完了，答案是 42。"'))
    assert.ok(bodyText.includes('"type":"tool_call"'))
    assert.ok(bodyText.includes('data: [DONE]'))
    // Reply = round 1 + round 2 text concatenated; the half-sentence is NOT lost.
    const toolRows = store.messageLog.filter((row) => row.role === 'assistant' && row.metadata?.kind === 'tool')
    assert.equal(toolRows.length, 1)
    assert.equal(store.messageLog.at(-1)?.role, 'assistant')
    assert.equal(store.messageLog.at(-1)?.content, '好的，查完了，答案是 42。')
  })

  test('JSON path (stream:false): tool rounds preserve intermediate half-sentences in the reply', async () => {
    const store = makeMockStore()
    const toolArgs = JSON.stringify({ query: 'x' })
    let fetchCalls = 0
    mock.method(globalThis, 'fetch', async (input: unknown) => {
      if (isAnySearchCall(input)) return anySearchResults()
      fetchCalls += 1
      if (fetchCalls === 1) {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '好的，', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'web_search', arguments: toolArgs } }] } }],
          }),
          { status: 200 },
        )
      }
      if (fetchCalls === 2) {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '我先查一下。', tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'web_search', arguments: toolArgs } }] } }],
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: '查完了，答案是 42。' } }] }), { status: 200 })
    })

    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { message: '查一下', stream: false },
    }))
    assert.equal(res.status, 200)
    const body = (await res.json()) as { ok: boolean; reply: string }
    assert.equal(fetchCalls, 3)
    // Round 1 + round 2 prose survive the tool rounds — no more last-turn loss.
    assert.equal(body.reply, '好的，我先查一下。查完了，答案是 42。')
    assert.equal(store.messageLog.at(-1)?.role, 'assistant')
    assert.equal(store.messageLog.at(-1)?.content, '好的，我先查一下。查完了，答案是 42。')
    const toolRows = store.messageLog.filter((row) => row.role === 'assistant' && row.metadata?.kind === 'tool')
    assert.equal(toolRows.length, 2)
  })

  test('JSON path: a blob_read asMedia tool result flows to the gateway as image_url parts, then retries without images on a vision-400', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore({ 'projects/eo-self/photo.png': 'fake-png' })
    injectBlobStoreForTesting(blob)
    const toolArgs = JSON.stringify({ key: 'photo.png', asMedia: true })
    const bodies: Array<Record<string, unknown>> = []
    let fetchCalls = 0
    mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
      fetchCalls += 1
      if (init?.body) bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      if (fetchCalls === 1) {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '我来看看。', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'blob_read', arguments: toolArgs } }] } }],
          }),
          { status: 200 },
        )
      }
      if (fetchCalls === 2) {
        return new Response('{"error":"image_url is not supported by this model"}', { status: 400 })
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: '抱歉，我无法直接看图。' } }] }), { status: 200 })
    })

    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { message: '看看这张图片', stream: false },
    }))
    assert.equal(res.status, 200)
    const body = (await res.json()) as { ok: boolean; reply: string }
    assert.equal(body.reply, '抱歉，我无法直接看图。')
    assert.equal(fetchCalls, 3)

    // The second request carries the tool result as a multimodal content array.
    const second = bodies[1]?.messages as Array<{ role: string; content: unknown }>
    const toolRow = [...second].reverse().find((m) => m.role === 'tool')
    assert.ok(Array.isArray(toolRow?.content))
    assert.deepEqual(toolRow?.content, [
      { type: 'image_url', image_url: { url: 'data:image/png;base64,ZmFrZS1wbmc=' } },
    ])

    // The vision-degraded retry (call 3) must contain no image_url anywhere.
    const third = JSON.stringify(bodies[2]?.messages ?? [])
    assert.ok(!third.includes('image_url'))
  })

  test('JSON path (stream:false): tool-only rounds end in a forced-text final round (no neutral note)', async () => {
    const store = makeMockStore()
    const toolArgs = JSON.stringify({ query: 'x' })
    let fetchCalls = 0
    mock.method(globalThis, 'fetch', async (input: unknown) => {
      if (isAnySearchCall(input)) return anySearchResults()
      fetchCalls += 1
      // Rounds 1-2: pure tool calls with zero prose. Round 3: the final round
      // withholds tools, so the model answers in words — the reply is the text.
      if (fetchCalls <= 2) {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '', tool_calls: [{ id: `call_${fetchCalls}`, type: 'function', function: { name: 'web_search', arguments: toolArgs } }] } }],
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '查完了，答案是 42。' } }] }),
        { status: 200 },
      )
    })

    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { message: '查一下', stream: false },
    }))
    assert.equal(res.status, 200)
    const body = (await res.json()) as { ok: boolean; reply: string }
    assert.equal(body.reply, '查完了，答案是 42。')
    assert.equal(store.messageLog.at(-1)?.role, 'assistant')
    assert.equal(store.messageLog.at(-1)?.content, '查完了，答案是 42。')
    // Rounds 1-2 recorded their tools; the forced-text final round had none.
    const toolRows = store.messageLog.filter((row) => row.role === 'assistant' && row.metadata?.kind === 'tool')
    assert.equal(toolRows.length, 2)
  })

  test('streaming gateway failure surfaces as an SSE error_message event', async () => {
    const store = makeMockStore()
    mock.method(globalThis, 'fetch', async () => new Response('boom', { status: 503 }))

    const res = await chatOnRequest(makeContext({ store, env: gatewayEnv() as Env, body: { message: '你好' } }))
    assert.equal(res.status, 200) // SSE transports errors inside the event stream
    assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/)
    const bodyText = await res.text()
    assert.ok(bodyText.includes('"type":"error_message"'))
    assert.ok(bodyText.includes('AI gateway HTTP 503'))
  })

  test('image request sends multimodal content parts to the gateway and persists a marked row', async () => {
    const store = makeMockStore()
    const bodies: Array<Record<string, unknown>> = []
    mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return new Response(JSON.stringify(llmTextResponse('我看到你发来的图片了。')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { message: '看看这张图', images: ['data:image/png;base64,AAA'], stream: false },
    }))
    assert.equal(res.status, 200)
    const env = (await res.json()) as { ok: boolean; reply: string }
    assert.equal(env.reply, '我看到你发来的图片了。')

    const messages = (bodies[0] as { messages: Array<{ role: string; content: unknown }> }).messages
    const last = messages.at(-1)
    assert.equal(last?.role, 'user')
    const parts = last?.content as Array<{ type: string; text?: string; image_url?: { url: string } }>
    assert.ok(Array.isArray(parts))
    assert.equal(parts[0]?.type, 'text')
    assert.equal(parts[0]?.text, '看看这张图')
    assert.equal(parts[1]?.type, 'image_url')
    assert.equal(parts[1]?.image_url?.url, 'data:image/png;base64,AAA')

    // History stored the array as a JSON string tagged image-user.
    const userRow = store.messageLog.find((row) => row.role === 'user' && row.metadata?.kind === 'image-user')
    assert.ok(userRow, 'image user row is persisted')
    assert.equal(typeof userRow?.content, 'string')
    const stored = JSON.parse(userRow?.content ?? '') as Array<{ type: string }>
    assert.equal(stored[1]?.type, 'image_url')
  })

  test('image-enabled turn accepts an image-only request (no text)', async () => {
    const store = makeMockStore()
    mock.method(globalThis, 'fetch', async () =>
      new Response(JSON.stringify(llmTextResponse('我收到了图片。')), { status: 200 }))
    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { message: '', images: ['data:image/png;base64,AAA'], stream: false },
    }))
    assert.equal(res.status, 200)
    const body = (await res.json()) as { ok: boolean; reply: string }
    assert.equal(body.reply, '我收到了图片。')
  })

  test('rejects a remote http(s) image URL (P2-2: SSRF / cost transfer)', async () => {
    const store = makeMockStore()
    let calls = 0
    mock.method(globalThis, 'fetch', async () => {
      calls += 1
      return new Response(JSON.stringify(llmTextResponse('不应走到网关。')), { status: 200 })
    })

    await assert.rejects(
      runChat(makeContext({ store, env: gatewayEnv() as Env }), {
        message: '看图',
        images: ['https://example.com/pic.png'],
      }),
      /data:image/,
    )
    assert.equal(calls, 0)
  })

  test('L-7: rejects non-bitmap data: URLs like image/svg+xml', async () => {
    const store = makeMockStore()
    let calls = 0
    mock.method(globalThis, 'fetch', async () => {
      calls += 1
      return new Response(JSON.stringify(llmTextResponse('x')), { status: 200 })
    })

    await assert.rejects(
      runChat(makeContext({ store, env: gatewayEnv() as Env }), {
        message: '看图',
        images: ['data:image/svg+xml;base64,PHN2Zz4='],
      }),
      /data:image/,
    )
    // A raster data URL (png/jpeg/gif/webp) is still accepted.
    const ok = await runChat(makeContext({ store, env: gatewayEnv() as Env }), {
      message: '看图',
      images: ['data:image/gif;base64,R0lGODlh'],
    })
    assert.equal(ok.reply, 'x')
    assert.equal(calls, 1, 'only the gif turn reaches the gateway')
  })

  test('rejects more than 4 images (P2-2, aligned with frontend MAX_ATTACHMENTS=4)', async () => {
    const store = makeMockStore()
    let calls = 0
    mock.method(globalThis, 'fetch', async () => {
      calls += 1
      return new Response(JSON.stringify(llmTextResponse('x')), { status: 200 })
    })

    await assert.rejects(
      runChat(makeContext({ store, env: gatewayEnv() as Env }), {
        message: '看图',
        images: Array.from({ length: 5 }, (_, i) => `data:image/png;base64,AAAA${i}`),
      }),
      /最多发送 4 张/,
    )
    assert.equal(calls, 0)
  })

  test('rejects an oversized base64 image over 4MB (P2-2)', async () => {
    const store = makeMockStore()
    let calls = 0
    mock.method(globalThis, 'fetch', async () => {
      calls += 1
      return new Response(JSON.stringify(llmTextResponse('x')), { status: 200 })
    })
    // ~4.2MB decoded: 5.6M base64 chars → floor(5.6M*3/4) = 4.2M bytes > 4MB.
    const big = `data:image/png;base64,${'A'.repeat(5_600_000)}`

    await assert.rejects(
      runChat(makeContext({ store, env: gatewayEnv() as Env }), {
        message: '看图',
        images: [big],
      }),
      /4MB/,
    )
    assert.equal(calls, 0)
  })

  test('vision-unsupported 400 retries WITHOUT images and appends the degraded system note', async () => {
    const store = makeMockStore()
    const bodies: Array<Record<string, unknown>> = []
    let calls = 0
    mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
      calls += 1
      if (init?.body) bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      if (calls === 1) {
        return new Response('{"error":"image_url is not supported by this model"}', { status: 400 })
      }
      return new Response(JSON.stringify(llmTextResponse('抱歉我无法直接看图，你把图片内容告诉我好吗？')), { status: 200 })
    })

    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { message: '看图', images: ['data:image/png;base64,AAA'], stream: false },
    }))
    assert.equal(res.status, 200)
    const body = (await res.json()) as { ok: boolean; reply: string }
    assert.equal(body.reply, '抱歉我无法直接看图，你把图片内容告诉我好吗？')
    assert.equal(calls, 2)

    // First attempt carries the image parts.
    const first = (bodies[0]?.messages as Array<{ role: string; content: unknown }>).at(-1)
    assert.ok(Array.isArray(first?.content))

    // Retry: no image_url anywhere, system prompt mentions the degraded vision.
    const second = bodies[1]?.messages as Array<{ role: string; content: unknown }>
    assert.match(String(second[0]?.content), /当前模型不支持视觉输入/)
    assert.ok(!JSON.stringify(second).includes('image_url'))
    const degradedUser = second.at(-1)
    assert.equal(typeof degradedUser?.content, 'string')
  })

  test('vision-unsupported 400 retries inside the SSE streaming path', async () => {
    const store = makeMockStore()
    let calls = 0
    mock.method(globalThis, 'fetch', async () => {
      calls += 1
      if (calls === 1) {
        return new Response('{"error":"this model does not support vision input"}', { status: 400 })
      }
      const encoder = new TextEncoder()
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: '我看' } }] })}\n\n`))
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: '不了图' } }] })}\n\n`))
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
          controller.close()
        },
      })
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })

    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { message: '看图', images: ['data:image/png;base64,AAA'] },
    }))
    assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/)
    // The SSE generator runs lazily while the body is drained — fetch counters
    // and persistence are only meaningful AFTER the stream fully resolves.
    const bodyText = await res.text()
    assert.equal(calls, 2)
    assert.ok(bodyText.includes('data: [DONE]'))
    // Deltas arrive as separate SSE events; the client assembles them itself.
    assert.ok(bodyText.includes('"content":"我看"'))
    assert.ok(bodyText.includes('"content":"不了图"'))
    // The degraded reply persists the ACCUMULATED full text.
    assert.equal(store.messageLog.at(-1)?.role, 'assistant')
    assert.equal(store.messageLog.at(-1)?.content, '我看不了图')
  })

  test('file upload stores arbitrary files to the conversation-scoped blob and replays their metadata', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const bodies: Array<Record<string, unknown>> = []
    mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return new Response(JSON.stringify(llmTextResponse('我读一下你发的 markdown。')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    // A plain-text markdown file plus a binary zip, both as data URLs.
    const mdB64 = btoa('# Title\n\nHello body')
    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: {
        message: '帮我分析这个文件',
        files: [
          { name: 'notes.md', type: 'text/markdown', data: `data:text/markdown;base64,${mdB64}` },
          { name: 'archive.zip', type: 'application/zip', data: 'data:application/zip;base64,UEsFBg==' },
        ],
        stream: false,
      },
    }))
    assert.equal(res.status, 200)
    const body = (await res.json()) as { ok: boolean; reply: string }
    assert.equal(body.reply, '我读一下你发的 markdown。')

    // Files are stored under the conversation-scoped uploads prefix (not memory/,
    // not _internal/), and the bytes survive (base64-decoded).
    const keys = [...blob.blobMap.keys()].filter((k) => k.startsWith(`projects/${SELF_ID}/uploads/`))
    assert.equal(keys.length, 2, 'both uploads are persisted to the conversation-scoped blob')
    const mdKey = keys.find((k) => k.endsWith('notes.md'))
    assert.ok(mdKey, 'markdown file stored under uploads/...-notes.md')
    assert.equal(blob.blobMap.get(mdKey as string), '# Title\n\nHello body', 'text file bytes are preserved')

    // The user message is stored as kind:'file-user' with file metadata, and the
    // model receives a readable text description referencing each blob key.
    const userRow = store.messageLog.find((row) => row.role === 'user' && row.metadata?.kind === 'file-user')
    assert.ok(userRow, 'file-user row is persisted')
    const meta = userRow?.metadata as { files?: Array<{ key: string; name: string; mime: string; size: number }> }
    assert.equal(meta.files?.length, 2)
    assert.ok(meta.files?.some((f) => f.name === 'notes.md' && f.mime === 'text/markdown'))
    assert.equal(typeof userRow?.content, 'string')

    const last = (bodies[0]?.messages as Array<{ role: string; content: unknown }>).at(-1)
    assert.equal(typeof last?.content, 'string')
    assert.match(String(last?.content), /notes\.md/)
    assert.match(String(last?.content), /blob key `uploads\//)
  })

  test('only-file upload: the model receives the FILE_REFERENCE text, not a hardcoded prefix', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const bodies: Array<Record<string, unknown>> = []
    mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return new Response(JSON.stringify(llmTextResponse('收到了。')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    // No `message` at all: the user only attached a file.
    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: {
        files: [{ name: 'notes.md', type: 'text/markdown', data: `data:text/markdown;base64,${btoa('# Title')}` }],
        stream: false,
      },
    }))
    assert.equal(res.status, 200)

    const last = (bodies[0]?.messages as Array<{ role: string; content: unknown }>).at(-1)
    const content = String(last?.content)
    // Only-file: the model sees just the file reference line — no "（用户发送了文件）" placeholder.
    assert.ok(!content.includes('（用户发送了文件）'), 'no hardcoded 兜底 prefix for a message-less file upload')
    assert.match(content, /用户发送了文件[「“]notes\.md[」”]/)
    assert.match(content, /类型 text\/markdown/)
    assert.match(content, /blob key `uploads\//)
    assert.ok(!content.includes('\n'), 'a single bare file yields exactly one reference line')
  })

  test('file upload with a message: user words come first, then the FILE_REFERENCE line', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const bodies: Array<Record<string, unknown>> = []
    mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return new Response(JSON.stringify(llmTextResponse('好。')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: {
        message: '帮我看看这个',
        files: [{ name: 'a.txt', type: 'text/plain', data: 'data:text/plain;base64,QQ==' }],
        stream: false,
      },
    }))
    assert.equal(res.status, 200)

    const last = (bodies[0]?.messages as Array<{ role: string; content: unknown }>).at(-1)
    const content = String(last?.content)
    assert.ok(content.startsWith('帮我看看这个\n'), 'user message leads the file-user content')
    assert.match(content, /用户发送了文件[「“]a\.txt[」”]/)
    assert.match(content, /blob key `uploads\//)
  })

  test('images + files together are accepted (200): image parts AND file reference both reach the model, metadata keeps both', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const bodies: Array<Record<string, unknown>> = []
    mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return new Response(JSON.stringify(llmTextResponse('看到了图和文件。')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: {
        message: '看图也带文件',
        images: ['data:image/png;base64,AAA'],
        files: [{ name: 'a.txt', type: 'text/plain', data: 'data:text/plain;base64,QQ==' }],
        stream: false,
      },
    }))
    assert.equal(res.status, 200)
    const env = (await res.json()) as { ok?: boolean; reply?: string }
    assert.equal(env.reply, '看到了图和文件。')

    // The upload blob IS written (not orphaned) and the image-user row carries
    // the file metadata alongside the image marker.
    const uploadKeys = [...blob.blobMap.keys()].filter((k) => k.includes('/uploads/'))
    assert.equal(uploadKeys.length, 1, 'the uploaded file is persisted to the conversation-scoped blob')
    const userRow = store.messageLog.find((row) => row.role === 'user' && row.metadata?.kind === 'image-user')
    assert.ok(userRow, 'image-user row is persisted')
    const meta = userRow?.metadata as {
      hasImage?: boolean
      files?: Array<{ key: string; name: string; mime: string; size: number }>
    }
    assert.equal(meta.hasImage, true)
    assert.equal(meta.files?.length, 1)
    assert.equal(meta.files?.[0]?.name, 'a.txt')
    assert.equal(meta.files?.[0]?.mime, 'text/plain')
    assert.match(meta.files?.[0]?.key ?? '', /uploads\//)

    // Model content: one text part carrying the message + FILE_REFERENCE line,
    // followed by the image_url part.
    const last = (bodies[0]?.messages as Array<{ role: string; content: unknown }>).at(-1)
    const parts = last?.content as Array<{ type: string; text?: string; image_url?: { url: string } }>
    assert.ok(Array.isArray(parts))
    assert.equal(parts.length, 2)
    assert.equal(parts[0]?.type, 'text')
    assert.match(parts[0]?.text ?? '', /^看图也带文件\n/)
    assert.match(parts[0]?.text ?? '', /用户发送了文件[「“]a\.txt[」”]/)
    assert.match(parts[0]?.text ?? '', /blob key `uploads\//)
    assert.equal(parts[1]?.type, 'image_url')
    assert.equal(parts[1]?.image_url?.url, 'data:image/png;base64,AAA')

    // Persisted content array matches (loadMessages restores the parts on later turns).
    const stored = JSON.parse(String(userRow?.content ?? '')) as Array<{ type: string; text?: string }>
    assert.equal(stored.length, 2)
    assert.equal(stored[0]?.type, 'text')
    assert.match(stored[0]?.text ?? '', /用户发送了文件[「“]a\.txt[」”]/)
    assert.equal(stored[1]?.type, 'image_url')
  })

  test('frontend maximum shape: 4 images + 4 files (each image also in files[]) is accepted', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    mockGateway(llmTextResponse('收到。'))
    const imgs = Array.from({ length: 4 }, (_, i) => `data:image/png;base64,${btoa(`img${i}`)}`)
    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: {
        message: '四张图',
        images: imgs,
        files: imgs.map((data, i) => ({ name: `img${i}.png`, type: 'image/png', data })),
        stream: false,
      },
    }))
    const payload = (await res.json()) as { ok?: boolean; reply?: string; error?: string }
    assert.equal(res.status, 200, `unexpected error: ${payload.error ?? ''}`)
    const uploadKeys = [...blob.blobMap.keys()].filter((k) => k.includes('/uploads/'))
    assert.equal(uploadKeys.length, 4, 'all four image copies are stored as files')
  })

  test('a validation error (too many files) is a 400, not a 500', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: {
        message: 'x',
        files: Array.from({ length: 5 }, () => 'data:text/plain;base64,QQ=='),
        stream: false,
      },
    }))
    assert.equal(res.status, 400)
    const body = (await res.json()) as { ok?: boolean; error?: string }
    assert.match(body.error ?? '', /最多发送 4 个文件/)
  })

  test('an empty request (no message, no attachments) is a 400', async () => {
    const store = makeMockStore()
    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { message: '   ', stream: false },
    }))
    assert.equal(res.status, 400)
    const body = (await res.json()) as { ok?: boolean; error?: string }
    assert.match(body.error ?? '', /message is required/)
  })

  test('L2: a punctuation-only filename (no alphanumeric) falls back to "file" in the blob key', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    mockGateway(llmTextResponse('ok'))
    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: {
        message: '这个文件名叫...',
        files: [{ name: '...', type: 'text/plain', data: 'data:text/plain;base64,QQ==' }],
        stream: false,
      },
    }))
    assert.equal(res.status, 200)
    // sanitizeFileName drops a name with no alphanumeric char to 'file', so the
    // blob key ends in '-file' rather than the raw punctuation segment.
    const keys = [...blob.blobMap.keys()].filter((k) => k.includes('/uploads/'))
    assert.equal(keys.length, 1)
    assert.match(keys[0] ?? '', /-[a-zA-Z0-9]*file$/)
    assert.ok(!(keys[0] ?? '').endsWith('-...'), 'punctuation-only name is not used verbatim')
  })

  test('file upload accepts a bare data URL string and rejects oversized files', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    mockGateway(llmTextResponse('ok'))
    const ctx = makeContext({ store, env: gatewayEnv() as Env })

    // Bare string data URL (no name/type object) is accepted.
    const ok = await runChat(ctx, {
      message: '处理这个',
      files: ['data:text/plain;base64,aGVsbG8='],
    })
    assert.equal(ok.reply, 'ok')
    const keys = [...blob.blobMap.keys()].filter((k) => k.startsWith(`projects/${SELF_ID}/uploads/`))
    assert.equal(keys.length, 1)
    assert.equal(blob.blobMap.get(keys[0] as string), 'hello')

    // Over 4MB decoded is rejected before reaching the gateway.
    await assert.rejects(
      runChat(ctx, {
        message: 'x',
        files: [`data:application/octet-stream;base64,${'A'.repeat(5_600_000)}`],
      }),
      /4MB/,
    )
  })

  test('file upload rejects a remote URL and caps the per-turn file count', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const ctx = makeContext({ store, env: gatewayEnv() as Env })

    await assert.rejects(
      runChat(ctx, {
        message: 'x',
        files: ['https://example.com/a.pdf'],
      }),
      /data:<mime>/,
    )

    await assert.rejects(
      runChat(ctx, {
        message: 'x',
        files: [
          'data:text/plain;base64,QQ==',
          'data:text/plain;base64,Qg==',
          'data:text/plain;base64,Qw==',
          'data:text/plain;base64,RA==',
          'data:text/plain;base64,RQ==',
        ],
      }),
      /最多发送 4 个文件/,
    )
  })

  test('a non-image 400 is NOT retried and surfaces as a JSON error', async () => {
    const store = makeMockStore()
    let calls = 0
    mock.method(globalThis, 'fetch', async () => {
      calls += 1
      return new Response('{"error":"messages[1]: missing field name"}', { status: 400 })
    })

    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { message: '看图', images: ['data:image/png;base64,AAA'], stream: false },
    }))
    assert.equal(calls, 1)
    assert.equal(res.status, 500) // errorResponse maps the gateway 400 to a stable 500
    const body = (await res.json()) as { ok: boolean; error: string }
    assert.match(body.error, /AI gateway HTTP 400/)
  })

  test('LLM failure archives an error chatlog record and never writes it to the store (JSON path)', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    mock.method(globalThis, 'fetch', async () => new Response('boom', { status: 503 }))

    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { message: '你好', stream: false },
    }))
    assert.equal(res.status, 500)
    const body = (await res.json()) as { ok: boolean; error: string }
    assert.match(body.error, /AI gateway HTTP 503/)

    // The failure is archived to the chatlog with kind:'error' so /history shows it.
    const chatlog = (blob.blobMap.get(`chatlog/${dateKey(new Date())}.jsonl`) ?? '')
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as { role: string; kind: string; content: string })
    const errorRecord = chatlog.find((record) => record.kind === 'error')
    assert.ok(errorRecord, 'an error record is archived into the chatlog')
    assert.match(errorRecord?.content ?? '', /这次回复失败了/)
    assert.match(errorRecord?.content ?? '', /AI gateway HTTP 503/)

    // The store keeps ONLY the user message — the AI context never sees the error noise.
    assert.equal(store.messageLog.length, 1)
    assert.equal(store.messageLog[0]?.role, 'user')
    assert.equal(store.messageLog[0]?.content, '你好')
  })

  test('LLM failure archives an error chatlog record on the streaming path too', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    mock.method(globalThis, 'fetch', async () => new Response('boom', { status: 503 }))

    const res = await chatOnRequest(makeContext({ store, env: gatewayEnv() as Env, body: { message: '你好' } }))
    assert.equal(res.status, 200) // SSE transports errors inside the stream
    const bodyText = await res.text()
    assert.ok(bodyText.includes('"type":"error_message"'))
    assert.ok(bodyText.includes('AI gateway HTTP 503'))

    const chatlog = (blob.blobMap.get(`chatlog/${dateKey(new Date())}.jsonl`) ?? '')
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as { kind: string; content: string })
    const errorRecord = chatlog.find((record) => record.kind === 'error')
    assert.ok(errorRecord, 'an error record is archived into the chatlog')
    assert.match(errorRecord?.content ?? '', /这次回复失败了/)

    // Store has only the user row (no assistant, no error row).
    assert.equal(store.messageLog.length, 1)
    assert.equal(store.messageLog[0]?.role, 'user')
  })

  test('P1-2: the streaming turn winds down once the cumulative tool-result budget is spent', async () => {
    const store = makeMockStore()
    const blob = makeMockBlobStore({ 'memory/big.txt': 'x'.repeat(4000) })
    injectBlobStoreForTesting(blob)
    const encoder = new TextEncoder()
    const toolArgs = JSON.stringify({ key: 'memory/big.txt' })
    const fourToolDelta = {
      choices: [{
        delta: {
          tool_calls: Array.from({ length: 4 }, (_, i) => ({
            index: i,
            id: `call_${i + 1}`,
            type: 'function',
            function: { name: 'blob_read', arguments: toolArgs },
          })),
        },
      }],
    }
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
    let fetchCalls = 0
    mock.method(globalThis, 'fetch', async () => {
      fetchCalls += 1
      // Rounds 1-2: 4×4000-char blob reads each (32K total). Round 3: one more
      // read would push past the budget, so the turn winds down immediately.
      if (fetchCalls <= 2) return stream([fourToolDelta])
      if (fetchCalls === 3) {
        return stream([
          { choices: [{ delta: { content: '到这里预算不够了，我先停手。' } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_9', type: 'function', function: { name: 'blob_read', arguments: toolArgs } }] } }] },
        ])
      }
      return stream([{ choices: [{ delta: { content: '不该到达的第 4 轮。' } }] }])
    })

    const res = await chatOnRequest(makeContext({ store, env: gatewayEnv() as Env, body: { message: '查一下' } }))
    assert.equal(res.status, 200)
    const bodyText = await res.text()
    // The wind-down happens on round 3 — no round 4 fetch is ever made.
    assert.equal(fetchCalls, 3)
    // 4 + 4 + 1 tools executed before the wind-down.
    assert.equal((bodyText.match(/"type":"tool_result"/g) ?? []).length, 9)
    assert.equal(store.messageLog.at(-1)?.role, 'assistant')
    assert.equal(store.messageLog.at(-1)?.content, '到这里预算不够了，我先停手。')
  })

  test('P2-6: the streaming final round ignores a stubborn tool_call and ends in words (exactly CHAT_MAX_TURNS rounds)', async () => {
    const store = makeMockStore()
    const encoder = new TextEncoder()
    const toolArgs = JSON.stringify({ query: 'x' })
    const toolCallDelta = {
      choices: [{ delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name: 'web_search', arguments: toolArgs } }] } }],
    }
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
    let fetchCalls = 0
    const bodies: Array<Record<string, unknown>> = []
    mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
      if (isAnySearchCall(_input)) return anySearchResults()
      fetchCalls += 1
      if (init?.body) bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      if (fetchCalls < 32) return stream([toolCallDelta])
      // Final round: tools are withheld, but the stub STILL emits a tool_call
      // delta plus words — the turn must end in words anyway.
      return stream([
        toolCallDelta,
        { choices: [{ delta: { content: '最后的话。' } }] },
      ])
    })

    const res = await chatOnRequest(makeContext({ store, env: gatewayEnv() as Env, body: { message: '查一下' } }))
    assert.equal(res.status, 200)
    const bodyText = await res.text()
    assert.equal(fetchCalls, 32) // terminated exactly at CHAT_MAX_TURNS, no infinite loop
    assert.ok(bodyText.includes('"content":"最后的话。"'))
    assert.ok(bodyText.includes('data: [DONE]'))
    assert.equal(store.messageLog.at(-1)?.role, 'assistant')
    assert.equal(store.messageLog.at(-1)?.content, '最后的话。')
    // The final round withholds tools: its request body carries no tools key.
    assert.ok(bodies.length >= 32)
    assert.ok(Array.isArray(bodies[0]?.tools), 'a normal round carries the tool definitions')
    assert.ok(!('tools' in (bodies[31] ?? {})), 'the final round must not send tools (forced text)')
  })

  test('P2-6/P2-5: streaming 5→4 truncation keeps the wire consistent and appends the truncation note', async () => {
    const store = makeMockStore()
    const encoder = new TextEncoder()
    const fiveToolDelta = {
      choices: [{
        delta: {
          tool_calls: Array.from({ length: 5 }, (_, i) => ({
            index: i,
            id: `call_${i + 1}`,
            type: 'function',
            function: { name: 'web_search', arguments: JSON.stringify({ query: `q${i}` }) },
          })),
        },
      }],
    }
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
    let fetchCalls = 0
    const bodies: Array<Record<string, unknown>> = []
    mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
      if (isAnySearchCall(_input)) return anySearchResults()
      fetchCalls += 1
      if (init?.body) bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      if (fetchCalls === 1) return stream([fiveToolDelta])
      return stream([{ choices: [{ delta: { content: 'done' } }] }])
    })

    const res = await chatOnRequest(makeContext({ store, env: gatewayEnv() as Env, body: { message: '查一下' } }))
    assert.equal(res.status, 200)
    const bodyText = await res.text()
    assert.equal(fetchCalls, 2)
    // Only 4 of the 5 requested tools executed.
    assert.equal((bodyText.match(/"type":"tool_result"/g) ?? []).length, 4)
    assert.equal((bodyText.match(/"type":"tool_call"/g) ?? []).length, 4)

    // The final-round request carries the truncated assistant tool_calls (P1-1)
    // plus the truncation note (P2-5).
    assert.ok(bodies.length >= 2)
    const sent = bodies[1]?.messages as Array<Record<string, unknown>>
    const assistant = sent.find((message) => message?.role === 'assistant')
    assert.ok(assistant, 'final-round body carries the assistant tool_calls message')
    const toolCalls = assistant?.tool_calls as Array<{ id: string }>
    assert.equal(toolCalls.length, 4)
    const toolResults = sent.filter((message) => message?.role === 'tool')
    assert.equal(toolResults.length, 4)
    for (const call of toolCalls) {
      assert.ok(
        toolResults.some((message) => message?.tool_call_id === call.id),
        `tool_call ${call.id} has a matching role:'tool' result`,
      )
    }
    assert.ok(
      sent.some((message) => message?.role === 'system' && String(message?.content).includes('本轮工具数达到上限 4')),
      'the truncation note is appended for the model',
    )
  })

  test('P2-6: an empty final-round reply falls back to the descriptive（模型没有输出正文）', async () => {
    const store = makeMockStore()
    const encoder = new TextEncoder()
    mock.method(globalThis, 'fetch', async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
          controller.close()
        },
      })
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })

    const res = await chatOnRequest(makeContext({ store, env: gatewayEnv() as Env, body: { message: '你好' } }))
    assert.equal(res.status, 200)
    await res.text()
    // No ai_response deltas were emitted, yet the persisted reply is informative.
    assert.equal(store.messageLog.at(-1)?.role, 'assistant')
    assert.equal(store.messageLog.at(-1)?.content, '（模型没有输出正文）')
  })

  test('P2-6: JSON path (stream:false) maps an empty model reply to the descriptive fallback', async () => {
    const store = makeMockStore()
    mock.method(globalThis, 'fetch', async () =>
      new Response(JSON.stringify(llmTextResponse('')), { status: 200 }))

    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { message: '你好', stream: false },
    }))
    assert.equal(res.status, 200)
    const body = (await res.json()) as { ok: boolean; reply: string }
    assert.equal(body.reply, '（模型没有输出正文）')
    assert.equal(store.messageLog.at(-1)?.role, 'assistant')
    assert.equal(store.messageLog.at(-1)?.content, '（模型没有输出正文）')
  })

  test('P2-3: JSON path rejects with the descriptive wall-clock timeout message', async () => {
    const store = makeMockStore()
    mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
      // Hang until the turn budget's abort fires (never resolves on its own).
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted by budget')))
      })
    })

    await assert.rejects(
      runChat(makeContext({ store, env: gatewayEnv() as Env }), { message: 'hi', timeoutMs: 5 }),
      (error: unknown) =>
        error instanceof Error && error.name === 'AbortError' && error.message.includes('跑太久了'),
    )
  })

  test('P2-3: errorResponse maps the descriptive chat timeout AbortError to a clear 499 body', async () => {
    const error = new Error(CHAT_TIMEOUT_MESSAGE)
    error.name = 'AbortError'
    const res = errorResponse(error)
    assert.equal(res.status, 499)
    const body = (await res.json()) as { ok: boolean; error: string }
    assert.equal(body.error, CHAT_TIMEOUT_MESSAGE)
  })
})

describe('POST /stop', () => {
  test('reports aborted when the platform util confirms it', async () => {
    const context = makeContext({ body: { conversation_id: 'eo-self' }, abortActiveRun: async () => ({ aborted: true }) })
    const res = await stopOnRequest(context)
    assert.equal(res.status, 200)
    const body = (await res.json()) as { ok: boolean; aborted: boolean }
    assert.equal(body.ok, true)
    assert.equal(body.aborted, true)
  })

  test('returns 400 when conversation_id is missing', async () => {
    const res = await stopOnRequest(makeContext({ body: {} }))
    assert.equal(res.status, 400)
    const body = (await res.json()) as { ok: boolean; error: string }
    assert.match(body.error, /conversation_id is required/)
  })

  test('runStop without utils reports not aborted', async () => {
    const result = await runStop(makeContext({}), 'eo-self')
    assert.equal(result.aborted, false)
  })
})