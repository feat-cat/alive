/**
 * Tests for the heartbeat turn logic (`agents/heartbeat.ts` — `runHeartbeat`,
 * which the /chat endpoint drives for requests with `source: 'heartbeat'`).
 *
 * The gateway fetch is mocked to return one or more payloads (tool-call rounds
 * then a final text). Blob access is injected with an in-memory store. All
 * mocks are restored in `afterEach`.
 *
 * Since heartbeat is free-form with no mood/energy parsing, the tests cover:
 * pure-text turns (zero sandbox), workspace tool turns (short-turn budget +
 * snapshot), blob tool turns (persistence), running without a sandbox while
 * the AI asks for a workspace tool, default degradation on empty/errored
 * output, MEMORY.md seeding on first use, and the system prompt carrying the
 * dynamic wall clock + the AI's memory (never MOOD/ENERGY parse hints).
 */
import { beforeEach, afterEach, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mock } from 'node:test'
import { injectBlobStoreForTesting } from '../agents/_blob-tools.ts'
import { onRequest as chatOnRequest } from '../agents/chat.ts'
import { runHeartbeat, HEARTBEAT_SYSTEM } from '../agents/heartbeat.ts'
import { setLlmRetryForTesting } from '../agents/_llm.ts'
import { dateKey, INITIAL_MEMORY_SEED } from '../agents/_memory.ts'
import { SELF_ID, type Env } from '../agents/_shared.ts'
import { SELF_STATE_KEY, type AgentState } from '../agents/_state.ts'
import {
  gatewayEnv,
  makeContext,
  makeMockBlobStore,
  makeMockSandbox,
  makeMockStore,
  type MockStore,
} from './_helpers.ts'

/** Instant retries: retries still happen but never sleep. */
const INSTANT_RETRY = { maxRetries: 3, backoffMs: [0, 0, 0] as const }

beforeEach(() => {
  setLlmRetryForTesting(INSTANT_RETRY)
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

/** Mock the AI gateway and expose how many LLM fetches actually happened. */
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

function mockGatewayError(status = 500): void {
  mock.method(globalThis, 'fetch', async () => new Response('boom', { status }))
}

function defaultSelfState(): AgentState {
  return { lastActivityAt: 0, created: 1 }
}

function withGatewayEnv(store: MockStore, sandbox?: ReturnType<typeof makeMockSandbox>): ReturnType<typeof makeContext> {
  return makeContext({ store, sandbox, env: gatewayEnv() as Env })
}

function lastLogKind(store: MockStore): string | undefined {
  const last = store.messageLog.at(-1)
  return (last?.metadata as { logKind?: string } | undefined)?.logKind
}

function savedSelfState(store: MockStore): AgentState {
  return store.stateMap.get(SELF_ID)?.get(SELF_STATE_KEY) as AgentState
}

afterEach(() => {
  mock.restoreAll()
  injectBlobStoreForTesting(null)
  setLlmRetryForTesting(null)
})

describe('runHeartbeat', () => {
  test('pure text output (no tools): zero sandbox, one heartbeat log, state updated', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    const sandbox = makeMockSandbox()
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const context = withGatewayEnv(store, sandbox)
    const gateway = mockGateway(llmTextResponse('安静地想了想今天的路，觉得一切还好。'))

    const result = await runHeartbeat(context)

    assert.equal(gateway.calls, 1)
    assert.equal(result.turns, 1)
    assert.equal(result.toolCount, 0)
    assert.equal(result.touchedSandbox, false)
    assert.equal(result.savedFiles, 0)
    assert.ok(result.text.includes('安静地想了想'))

    // Trigger message (kind=heartbeat) + the assistant heartbeat log.
    assert.equal(store.messageLog.length, 2)
    assert.equal(store.messageLog[0]?.role, 'user')
    assert.equal((store.messageLog[0]?.metadata as { kind?: string } | undefined)?.kind, 'heartbeat')
    assert.equal(lastLogKind(store), 'heartbeat')

    // State only tracks lastActivityAt (mood/energy are no longer persisted).
    const saved = savedSelfState(store)
    assert.ok(saved.lastActivityAt > 0)
    assert.equal('mood' in saved, false)
    assert.equal('energy' in saved, false)
    assert.equal(Object.hasOwn(saved, 'created'), true)

    // Sandbox untouched: the pure-text path never calls ensureWorkspace.
    assert.equal(sandbox.filesMap.size, 0)
  })

  test('workspace tool call: short-turn budget runs and workspace is snapshotted to Blob', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    const sandbox = makeMockSandbox()
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const context = withGatewayEnv(store, sandbox)
    const gateway = mockGateway(
      llmToolCallResponse('workspace_write', { path: 'src/index.ts', content: 'export const x = 1;\n' }),
      llmTextResponse('把入口文件写好了，今天先到这里。'),
    )

    const result = await runHeartbeat(context)

    assert.equal(gateway.calls, 2)
    assert.ok(result.turns >= 2)
    assert.equal(result.toolCount, 1)
    assert.equal(result.touchedSandbox, true)
    assert.ok(result.savedFiles >= 1)

    // File mirrored to sandbox AND persisted to Blob under the self workspace.
    assert.equal(sandbox.filesMap.get('projects/eo-self/workspace/src/index.ts'), 'export const x = 1;\n')
    assert.equal(blob.blobMap.get('projects/eo-self/workspace/src/index.ts'), 'export const x = 1;\n')
    assert.equal(lastLogKind(store), 'heartbeat')

    // The tool call is persisted into the shared history as a kind='tool' record.
    const toolRecord = store.messageLog.find((message) =>
      (message.metadata as { kind?: string } | undefined)?.kind === 'tool')
    assert.ok(toolRecord, 'tool call is recorded in the store history')
    assert.equal(toolRecord?.role, 'assistant')
    assert.equal((toolRecord?.metadata as { toolName?: string } | undefined)?.toolName, 'workspace_write')
    assert.match(toolRecord?.content ?? '', /workspace_write/)

    const saved = savedSelfState(store)
    assert.ok(saved.lastActivityAt > 0)
  })

  test('blob tool call: persists to Blob without touching the sandbox', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const context = withGatewayEnv(store)
    const gateway = mockGateway(
      llmToolCallResponse('blob_write', { key: 'memory/NOTES.md', content: '- 今天决定先完成注册页。\n' }),
      llmTextResponse('把今天的决定记进记忆了。'),
    )

    const result = await runHeartbeat(context)

    assert.equal(gateway.calls, 2)
    assert.equal(result.toolCount, 1)
    assert.equal(result.touchedSandbox, false)
    assert.equal(blob.blobMap.get('memory/NOTES.md'), '- 今天决定先完成注册页。\n')
    assert.equal(lastLogKind(store), 'heartbeat')

    const saved = savedSelfState(store)
    assert.ok(saved.lastActivityAt > 0)
  })

  test('without a sandbox the AI can still fall back to text: tool error, no crash', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    const context = withGatewayEnv(store)
    const gateway = mockGateway(
      llmToolCallResponse('workspace_list', {}),
      llmTextResponse('沙箱不可用，那就只写几句思考。'),
    )

    const result = await runHeartbeat(context)

    assert.equal(gateway.calls, 2)
    assert.equal(result.toolCount, 1)
    // The workspace tool was attempted but could not touch a sandbox; the
    // heartbeat must not throw, and should persist the AI's fallback text.
    assert.equal(result.touchedSandbox, true)
    assert.equal(result.savedFiles, 0)
    assert.ok(result.text.includes('沙箱不可用'))
    assert.equal(lastLogKind(store), 'heartbeat')

    const saved = savedSelfState(store)
    assert.ok(saved.lastActivityAt > 0)
  })

  test('no-sandbox AI falls back to text: runHeartbeat resolves with the fallback text', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    const context = withGatewayEnv(store)
    const gateway = mockGateway(
      llmToolCallResponse('workspace_list', {}),
      llmTextResponse('没有沙箱，先思考。'),
    )

    const result = await runHeartbeat(context)
    assert.equal(gateway.calls, 2)
    assert.equal(result.toolCount, 1)
    assert.equal(result.touchedSandbox, true)
    assert.ok(result.text.includes('没有沙箱'))
  })

  test('empty output degrades to a fallback log entry and still updates state', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    const context = withGatewayEnv(store)
    const gateway = mockGateway(llmTextResponse(''))

    const result = await runHeartbeat(context)

    assert.equal(gateway.calls, 1)
    assert.ok(result.text.length > 0)
    assert.equal(store.messageLog.length, 2) // trigger + assistant fallback
    assert.ok(store.messageLog[1]?.content.length > 0)

    const saved = savedSelfState(store)
    assert.ok(saved.lastActivityAt > 0)
  })

  test('P2-6: a stub that requests a tool on every round still ends in words at the final turn (exactly HEARTBEAT_MAX_TURNS)', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const context = withGatewayEnv(store)
    let fetchCalls = 0
    mock.method(globalThis, 'fetch', async () => {
      fetchCalls += 1
      // Every round requests a tool; the final round still does, but tools are
      // withheld there so the loop ignores the call and returns the words.
      return new Response(
        JSON.stringify({
          choices: [{
            message: {
              content: fetchCalls === 16 ? '最后一句。' : '',
              tool_calls: [{ id: `call_${fetchCalls}`, type: 'function', function: { name: 'blob_read', arguments: JSON.stringify({ key: 'memory/NOTES.md' }) } }],
            },
          }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const result = await runHeartbeat(context)

    assert.equal(fetchCalls, 16) // terminated exactly at HEARTBEAT_MAX_TURNS
    assert.ok(result.text.includes('最后一句。'))
    // 15 tool calls ran (rounds 1-15); the final round's request was ignored.
    assert.equal(result.toolCount, 15)
    assert.equal(result.turns, 16)
  })

  test('P3-9: a tool-executing heartbeat with no final text logs the tools-ran note, not the resting line', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const context = withGatewayEnv(store)
    let fetchCalls = 0
    mock.method(globalThis, 'fetch', async () => {
      fetchCalls += 1
      if (fetchCalls === 1) {
        return new Response(
          JSON.stringify(llmToolCallResponse('blob_read', { key: 'memory/NOTES.md' })),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      // Final round: tools withheld, and the model produces no text at all.
      return new Response(
        JSON.stringify(llmTextResponse('')),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const result = await runHeartbeat(context)

    assert.equal(result.toolCount, 1)
    assert.ok(result.text.includes('做了一些事'))
    assert.ok(!result.text.includes('只是路过'))
    // The quiet resting fallback stays for a zero-tool empty heartbeat.
    const last = store.messageLog.at(-1)
    assert.match(last?.content ?? '', /做了一些事/)
  })

  test('gateway failure: runHeartbeat rejects with the gateway error', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    mockGatewayError(503)

    await assert.rejects(() => runHeartbeat(withGatewayEnv(store)), /AI gateway HTTP 503/)
  })

  test('ALIVE_TURN_TIMEOUT_MS: a positive budget aborts the whole turn when the gateway hangs', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    // A gateway fetch that never resolves on its own; only the turn wall-clock
    // abort can end it.
    mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted by turn budget')))
      })
    })

    const context = makeContext({
      store,
      env: { ...gatewayEnv(), ALIVE_TURN_TIMEOUT_MS: '20' } as Env,
    })

    await assert.rejects(
      () => runHeartbeat(context),
      (error: unknown) => error instanceof Error && error.name === 'AbortError',
    )
  })

  test('LLM 503 with zero workspace calls: sandbox is never activated (no commands.run)', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    const sandbox = makeMockSandbox()
    const runCount = { value: 0 }
    const originalRun = sandbox.commands.run.bind(sandbox.commands)
    mock.method(sandbox.commands, 'run', async (cmd: string, opts?: { cwd?: string; timeout?: number }) => {
      runCount.value += 1
      return originalRun(cmd, opts)
    })
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const context = withGatewayEnv(store, sandbox)
    mockGatewayError(503)

    await assert.rejects(() => runHeartbeat(context), /AI gateway HTTP 503/)

    // A pure-text heartbeat that failed at the LLM must not warm up the
    // sandbox just to snapshot nothing (P2-3).
    assert.equal(runCount.value, 0)
    assert.equal(sandbox.filesMap.size, 0)
  })

  test('LLM failure archives a JSON error chatlog record and never writes it to the store', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    // A real user message is waiting — the failure must leave it unanswered in
    // the store so the next heartbeat still sees it.
    store.addMessage(SELF_ID, { role: 'user', content: '你在吗？', metadata: {} })
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    mockGatewayError(503)

    await assert.rejects(() => runHeartbeat(withGatewayEnv(store)), /AI gateway HTTP 503/)

    // The failure is archived to the chatlog with kind:'error' and a JSON
    // content so /history and the chatlog tools can render it structurally.
    const chatlog = (blob.blobMap.get(`chatlog/${dateKey(new Date())}.jsonl`) ?? '')
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as { role: string; kind: string; content: string })
    const errorRecord = chatlog.find((record) => record.kind === 'error')
    assert.ok(errorRecord, 'an error record is archived into the chatlog')
    const parsed = JSON.parse(errorRecord?.content ?? '') as { ok: boolean; error: string; name: string; ts: string }
    assert.equal(parsed.ok, false)
    assert.match(parsed.error, /AI gateway HTTP 503/)
    assert.equal(typeof parsed.name, 'string')
    assert.equal(typeof parsed.ts, 'string')

    // The store keeps ONLY the user message + the wake trigger — no error row,
    // no assistant row, so the AI context stays clean for the next heartbeat.
    assert.equal(store.messageLog.length, 2)
    assert.equal(store.messageLog[0]?.role, 'user')
    assert.equal(store.messageLog[0]?.content, '你在吗？')
    assert.equal(store.messageLog[1]?.role, 'user')
    assert.equal((store.messageLog[1]?.metadata as { kind?: string } | undefined)?.kind, 'heartbeat')
    assert.equal(lastLogKind(store), undefined)
  })

  test('LLM failure AFTER a workspace_* call: sandbox is snapshotted (partial progress saved)', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    const sandbox = makeMockSandbox()
    const runCount = { value: 0 }
    const originalRun = sandbox.commands.run.bind(sandbox.commands)
    mock.method(sandbox.commands, 'run', async (cmd: string, opts?: { cwd?: string; timeout?: number }) => {
      runCount.value += 1
      return originalRun(cmd, opts)
    })
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const context = withGatewayEnv(store, sandbox)
    let fetchCount = 0
    mock.method(globalThis, 'fetch', async () => {
      fetchCount += 1
      if (fetchCount === 1) {
        return new Response(
          JSON.stringify(llmToolCallResponse('workspace_write', {
            path: 'draft.ts',
            content: 'export const draft = 1;\n',
          })),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('boom', { status: 503 })
    })

    await assert.rejects(() => runHeartbeat(context), /AI gateway HTTP 503/)

    // A workspace tool DID run this turn, so the failure path snapshots the
    // sandbox to capture command-generated files too.
    assert.ok(runCount.value >= 1)
    // The written file survives in Blob (mirrored on write + snapshot).
    assert.equal(blob.blobMap.get('projects/eo-self/workspace/draft.ts'), 'export const draft = 1;\n')
  })

  test('runHeartbeat returns the HeartbeatResult envelope with text/turns/touchedSandbox', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    const context = withGatewayEnv(store)
    mockGateway(llmTextResponse('今天心情不错，留个脚印。'))

    const result = await runHeartbeat(context)
    assert.ok(result.text.includes('今天心情不错'))
    assert.equal(result.turns, 1)
    assert.equal(result.touchedSandbox, false)
    assert.equal('mood' in result, false)
    assert.equal('energy' in result, false)
  })

  test('runHeartbeat surfaces an error when the store is missing (never crashes)', async () => {
    const context = makeContext({ env: gatewayEnv() as Env })
    mockGateway(llmTextResponse('想写点什么。'))

    await assert.rejects(() => runHeartbeat(context), /Store is not available/)
  })

  test('auto-compacts an overgrown context before the decision turn', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    for (let i = 0; i < 6000; i += 1) {
      store.addMessage(SELF_ID, { role: 'assistant', content: `old-${i}`, metadata: { logKind: 'think' } })
    }
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    // A small `[2k]` window makes 6000×~2 tokens ≈ 12K tokens cross the 70%
    // trigger so the heartbeat auto-compacts the oldest 5% of tokens.
    const context = makeContext({ store, env: { ...gatewayEnv(), AI_GATEWAY_MODEL: '@makers/deepseek-v4.1-flash[2k]' } as Env })
    // Payload[0] feeds the compact LLM call, payload[1] feeds the decision turn.
    const gateway = mockGateway(
      llmTextResponse('早期记录被压缩。'),
      llmTextResponse('醒来，一切还好。'),
    )

    const result = await runHeartbeat(context)

    assert.equal(gateway.calls, 2) // compact + decision
    assert.ok(result.text.includes('醒来，一切还好。'))
    const messages = store.logs.get(SELF_ID) ?? []
    // Compacted the oldest ~5% of tokens (≈600 messages) then +1 summary,
    // +1 trigger user, +1 heartbeat log.
    assert.ok(messages.some((message) => (message.metadata as { kind?: string } | undefined)?.kind === 'summary'))
    assert.ok(messages.length < 6000)
    assert.equal(lastLogKind(store), 'heartbeat')
  })

  test('request body is a standard messages array: history entries + the wake trigger', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    store.addMessage(SELF_ID, { role: 'assistant', content: '早先折叠进摘要的内容', metadata: { kind: 'summary' } })
    for (let i = 0; i < 30; i += 1) {
      store.addMessage(SELF_ID, { role: 'assistant', content: `log-${i}`, metadata: { logKind: 'think' } })
    }
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const context = withGatewayEnv(store)
    const bodies: Array<Record<string, unknown>> = []
    mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return new Response(JSON.stringify(llmTextResponse('照常生活。')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    await runHeartbeat(context)

    // Usage is tiny, so no compact call: bodies[0] is the decision turn.
    assert.ok(bodies.length >= 1)
    const decision = bodies[0] as { messages: Array<{ role: string; content: string }> }
    assert.ok(Array.isArray(decision.messages))
    // One system message, then the full history as independent role entries.
    assert.ok(decision.messages.some((message) => message.role === 'system'))
    // The wake trigger is its own user message (not a clamped context blob).
    const trigger = decision.messages.find((message) => message.role === 'user')
    assert.ok(trigger, 'decision request has a user (wake) message')
    assert.match(trigger?.content ?? '', /此刻想做什么就做什么/)
    // History entries are independent messages — an early log a ".slice(-15)"
    // window would have dropped is present.
    assert.ok(decision.messages.some((message) => message.role === 'assistant' && message.content === 'log-0'))
    assert.ok(decision.messages.some((message) => message.role === 'assistant' && message.content === 'log-29'))
    // The compact summary message is in place BEFORE the recent stream, with a
    // [system: compact] identity prefix so the model does not read it as speech.
    const summaryIndex = decision.messages.findIndex((message) => message.content.includes('早先折叠进摘要的内容'))
    const log0Index = decision.messages.findIndex((message) => message.content === 'log-0')
    assert.ok(summaryIndex >= 0 && summaryIndex < log0Index)
    assert.match(decision.messages[summaryIndex]?.content ?? '', /^\[system: compact\]\n/)
    // The wake trigger is marked with [system: heartbeat] but stays role 'user'.
    assert.match(trigger?.content ?? '', /^\[system: heartbeat\]\n/)
    // The user trigger carries the wake text but no memory section (memory is in system).
    assert.doesNotMatch(trigger?.content ?? '', /## 我的记忆/)
  })

  test('ALIVE_MAX_TOOLS=0 disables tools: the heartbeat request body sends no tool definitions (parity with chat)', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    // `0` = tools disabled; a pure-text heartbeat must not send any tool
    // definition to the gateway (H1 fix — previously tools were always sent).
    const context = makeContext({
      store,
      env: { ...gatewayEnv(), ALIVE_MAX_TOOLS: '0' } as Env,
    })
    const bodies: Array<Record<string, unknown>> = []
    mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return new Response(JSON.stringify(llmTextResponse('只是安静醒着，没有动工具。')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    await runHeartbeat(context)

    assert.ok(bodies.length >= 1)
    const decision = bodies[0] as { tools?: unknown }
    // With ALIVE_MAX_TOOLS=0 the heartbeat sends no tool definitions to the
    // gateway — buildChatBody omits the `tools` key entirely for an empty set
    // (exactly like chat's JSON + streaming paths, parity for H1).
    assert.ok(!('tools' in decision), 'no tool definitions are sent when ALIVE_MAX_TOOLS=0')
  })

  test('heartbeat replays image-user history rows to the gateway as image_url parts (multimodal, like chat)', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    store.addMessage(SELF_ID, {
      role: 'user',
      content: JSON.stringify([
        { type: 'text', text: '看看这张图' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
      ]),
      metadata: { kind: 'image-user', hasImage: true },
    })
    store.addMessage(SELF_ID, { role: 'assistant', content: '早前回复', metadata: { logKind: 'chat' } })
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const context = withGatewayEnv(store)
    const bodies: Array<Record<string, unknown>> = []
    mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return new Response(JSON.stringify(llmTextResponse('醒来，一切还好。')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const result = await runHeartbeat(context)

    assert.ok(result.text.includes('醒来，一切还好。'))
    assert.ok(bodies.length >= 1)
    const decision = bodies[0] as { messages: Array<{ role: string; content: unknown }> }
    // The image-user history row reaches the gateway as a real multimodal
    // content array (image_url part preserved) — same as interactive chat.
    const imageRow = decision.messages.find((message) => message.role === 'user' && Array.isArray(message.content))
    assert.ok(imageRow, 'an image-user row is restored to a content array')
    const parts = imageRow?.content as Array<{ type: string; text?: string; image_url?: { url: string } }>
    assert.deepEqual(parts[1], { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } })
    // The text part and the wake trigger are still present.
    const all = JSON.stringify(decision.messages)
    assert.ok(all.includes('看看这张图'))
    assert.ok(all.includes('此刻想做什么就做什么'))
    // The old collapse placeholder is NOT used on a vision-capable first attempt.
    assert.ok(!all.includes('「图片已发送」'))
  })

  test('vision-unsupported 400: heartbeat degrades once and retries text-only with the system note', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    store.addMessage(SELF_ID, {
      role: 'user',
      content: JSON.stringify([
        { type: 'text', text: '看看这张图' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
      ]),
      metadata: { kind: 'image-user', hasImage: true },
    })
    store.addMessage(SELF_ID, { role: 'assistant', content: '早前回复', metadata: { logKind: 'chat' } })
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const context = withGatewayEnv(store)
    const bodies: Array<Record<string, unknown>> = []
    let calls = 0
    mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
      calls += 1
      if (init?.body) bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      if (calls === 1) {
        return new Response('{"error":"image_url is not supported by this model"}', { status: 400 })
      }
      return new Response(JSON.stringify(llmTextResponse('抱歉我看不了图，你把内容告诉我吧。')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const result = await runHeartbeat(context)

    // 1 multimodal attempt → vision-400 → 1 degraded text-only retry that succeeds.
    assert.equal(calls, 2)
    assert.ok(result.text.includes('抱歉我看不了图'))

    // First request carries the image_url parts (vision attempt).
    const first = bodies[0]?.messages as Array<{ role: string; content: unknown }>
    assert.ok(JSON.stringify(first).includes('image_url'))

    // Second request is fully text-only and the system prompt gained the note.
    const second = bodies[1]?.messages as Array<{ role: string; content: unknown }>
    const secondAll = JSON.stringify(second)
    assert.ok(!secondAll.includes('image_url'))
    assert.ok(!secondAll.includes('data:image'))
    assert.ok(!secondAll.includes('base64'))
    assert.match(String(second[0]?.content), /当前模型不支持视觉输入/)
    // The degraded user row is plain text (text part kept, image folded).
    const degradedUser = second.find((message) => message.role === 'user' && Array.isArray(message.content) === false)
    assert.ok(degradedUser && typeof degradedUser.content === 'string')
    assert.match(degradedUser.content, /看看这张图/)
  })

  test('non-vision gateway error (503) is NOT retried through the vision path', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    store.addMessage(SELF_ID, {
      role: 'user',
      content: JSON.stringify([
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
      ]),
      metadata: { kind: 'image-user', hasImage: true },
    })
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const context = withGatewayEnv(store)
    let calls = 0
    mock.method(globalThis, 'fetch', async () => {
      calls += 1
      return new Response('{"error":"upstream burst"}', { status: 503 })
    })

    await assert.rejects(() => runHeartbeat(context), /AI gateway HTTP 503/)
    // The transient-retry budget ran inside the LLM layer, but no vision
    // degradation ever fired — a 503 is not a vision-unsupported 400.
    assert.ok(calls >= 1)
  })

  test('heartbeat blob_read asMedia tool media is kept on the vision attempt and stripped on the degraded retry', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    const blob = makeMockBlobStore({ 'projects/eo-self/photo.png': 'fake-png' })
    injectBlobStoreForTesting(blob)
    const context = withGatewayEnv(store)
    const toolArgs = JSON.stringify({ key: 'photo.png', asMedia: true })
    const bodies: Array<Record<string, unknown>> = []
    let calls = 0
    mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
      calls += 1
      if (init?.body) bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      if (calls === 1) {
        // Round 1: heartbeat asks to look at the photo, gets the media result.
        return new Response(
          JSON.stringify({
            choices: [{
              message: {
                content: '我来看看。',
                tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'blob_read', arguments: toolArgs } }],
              },
            }],
          }),
          { status: 200 },
        )
      }
      if (calls === 2) {
        // Round 2 carries the asMedia image → vision-less gateway 400s.
        return new Response('{"error":"image_url is not supported by this model"}', { status: 400 })
      }
      return new Response(JSON.stringify(llmTextResponse('抱歉我无法直接看图。')), { status: 200 })
    })

    const result = await runHeartbeat(context)

    assert.ok(result.text.includes('抱歉我无法直接看图。'))
    // 1 tool round + 1 vision-400 + 1 degraded retry.
    assert.equal(calls, 3)
    // The vision attempt fed the asMedia image back as an image_url part.
    const second = bodies[1]?.messages as Array<{ role: string; content: unknown }>
    const toolRow = [...second].reverse().find((m) => m.role === 'tool')
    assert.ok(Array.isArray(toolRow?.content), 'tool result carried the media array')
    assert.ok(JSON.stringify(second).includes('image_url'))
    // The degraded retry stripped every image part, including the tool media.
    const third = JSON.stringify(bodies[2]?.messages ?? [])
    assert.ok(!third.includes('image_url'))
    assert.ok(!third.includes('data:image'))
    assert.ok(!third.includes('base64'))
  })

  test('system prompt = dynamic wall clock + MEMORY.md self, no MOOD/ENERGY hints', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    const blob = makeMockBlobStore({ 'memory/MEMORY.md': '# 我的记忆\n我是小蓝，喜欢安静地写代码。' })
    injectBlobStoreForTesting(blob)
    const context = withGatewayEnv(store)
    const bodies: Array<Record<string, unknown>> = []
    mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return new Response(JSON.stringify(llmTextResponse('今天适合休息。')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    await runHeartbeat(context)

    assert.ok(bodies.length >= 1)
    const decision = bodies[0] as { messages: Array<{ role: string; content: string }> }
    const system = decision.messages.find((message) => message.role === 'system')
    assert.ok(system, 'decision request has a system message')
    // Dynamic wall clock only (no fake mood/energy/project injected).
    assert.match(system.content, /现在是 20\d{2}-\d{2}-\d{2} 星期[一二三四五六日] \d{2}:\d{2}/)
    assert.match(system.content, / 我的记忆（MEMORY\.md）/)
    assert.match(system.content, /我是小蓝，喜欢安静地写代码。/)
    // The heartbeat identity line and solitude frame are present.
    assert.match(system.content, /You're not a chatbot/)
    assert.match(system.content, /awake on your own/)
    // The [system: …]-prefix identity guidance explains heartbeat + compact history.
    assert.match(system.content, /\[system: …\]/)
    assert.match(system.content, /aren't from a user/)
    assert.match(system.content, /automatic heartbeat/)
    // No mood/energy output markers are requested or parsed anymore.
    assert.doesNotMatch(system.content, /MOOD\s*:|ENERGY\s*:/)
    // The old menu-style option enumeration is gone.
    assert.doesNotMatch(system.content, /你可以：/)
    // Existing memory is left untouched (never overwritten by the seed).
    assert.equal(blob.blobMap.get('memory/MEMORY.md'), '# 我的记忆\n我是小蓝，喜欢安静地写代码。')
  })

  test('HEARTBEAT_SYSTEM frames the solitude, explains [system:…] markers, and sets the tool budget', () => {
    // The heartbeat system prompt leads with the solitude frame, keeps the
    // identity line, the compressed [system:…]-marker guidance, the shared tool
    // budget, and the "check for someone waiting" behaviour.
    assert.match(HEARTBEAT_SYSTEM, /awake on your own/)
    assert.match(HEARTBEAT_SYSTEM, /You're not a chatbot\. You're becoming someone/)
    // The [system: …]-marker identity guidance is compressed to one line.
    assert.match(HEARTBEAT_SYSTEM, /aren't from a user/)
    assert.match(HEARTBEAT_SYSTEM, /\[system: …\]/)
    assert.match(HEARTBEAT_SYSTEM, /automatic heartbeat/)
    assert.match(HEARTBEAT_SYSTEM, /a squeezed summary/)
    assert.match(HEARTBEAT_SYSTEM, /No prefix = a real conversation/)
    // The tool budget is shared between chat and heartbeat (one per request,
    // never both — so it is not duplicated per request). The number is NOT
    // hard-coded in the prompt: the ceiling is left to the system (ALIVE_MAX_TOOLS).
    assert.match(HEARTBEAT_SYSTEM, /Tool budget/)
    assert.doesNotMatch(HEARTBEAT_SYSTEM, /最多调用 4 个工具/)
    assert.match(HEARTBEAT_SYSTEM, /by the system/)
    assert.match(HEARTBEAT_SYSTEM, /save it all for the end/)
    // The "someone is waiting" behaviour stays first-class.
    assert.match(HEARTBEAT_SYSTEM, /answer them first/)
    assert.match(HEARTBEAT_SYSTEM, /solitude can wait/)
    // The solitude voice is first — the mechanism explanation comes after it.
    assert.ok(HEARTBEAT_SYSTEM.indexOf('awake on your own') < HEARTBEAT_SYSTEM.indexOf('[system: '))
  })

  test('HEARTBEAT_SYSTEM stays in its solitude narrative — chat-only conversation-mode never leaks in', () => {
    // The "someone is talking to you" block lives only in agents/chat.ts. A
    // heartbeat prompt must keep the solitude framing even when it reads chat
    // history in the shared stream — the two modes stay distinguishable.
    assert.doesNotMatch(HEARTBEAT_SYSTEM, /someone's talking to you/)
    assert.doesNotMatch(HEARTBEAT_SYSTEM, /how's it going/)
    assert.doesNotMatch(HEARTBEAT_SYSTEM, /Fewer tools, more curiosity/)
    // The new distinction line still keeps the solitude voice first.
    assert.match(HEARTBEAT_SYSTEM, /different kinds of days; don't mix them/)
    assert.match(HEARTBEAT_SYSTEM, /like talking/)
  })

  test('the system message sent to the gateway is unique and first', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    store.addMessage(SELF_ID, { role: 'user', content: '早先的问题', metadata: {} })
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const context = withGatewayEnv(store)
    const bodies: Array<Record<string, unknown>> = []
    mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return new Response(JSON.stringify(llmTextResponse('照常生活。')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    await runHeartbeat(context)

    assert.ok(bodies.length >= 1)
    const decision = bodies[0] as { messages: Array<{ role: string; content: string }> }
    const systems = decision.messages.filter((message) => message.role === 'system')
    assert.equal(systems.length, 1)
    // The single system message (persona + decision guidance) is index 0, before
    // every history entry — loadMessages skips stored system rows.
    assert.equal(decision.messages[0]?.role, 'system')
    assert.equal(decision.messages[0], systems[0])
  })

  test('first heartbeat seeds MEMORY.md with the birth guide, once', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const context = withGatewayEnv(store)
    const gateway = mockGateway(llmTextResponse('我刚醒来，还不认识自己。先留一句。'))

    await runHeartbeat(context)
    assert.equal(gateway.calls, 1)

    assert.ok(blob.blobMap.has('memory/MEMORY.md'))
    const memory = blob.blobMap.get('memory/MEMORY.md') ?? ''
    assert.equal(memory, INITIAL_MEMORY_SEED)
    assert.ok(memory.includes('MEMORY.md'))
    assert.ok(memory.includes('Who I am'))
    assert.ok(memory.includes('People I know'))
    assert.ok(memory.includes("Things I've learned"))

    // Age the first heartbeat's rows out of the 5-minute dedupe window so the
    // second run is a real heartbeat turn, not a dedupe no-op.
    const oldStamp = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    for (const message of store.logs.get(SELF_ID) ?? []) message.createdAt = oldStamp

    // A second heartbeat never overwrites the (now user-owned) memory.
    await runHeartbeat(context)
    assert.equal(gateway.calls, 2)
    assert.equal(blob.blobMap.get('memory/MEMORY.md'), memory)
  })

  test('diary is not injected into the prompt, but the output is still appended to today\'s diary', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    const blob = makeMockBlobStore({ 'memory/daily/2026-09-17.md': 'SECRET_DIARY_CONTENT' })
    injectBlobStoreForTesting(blob)
    const context = withGatewayEnv(store)
    const bodies: Array<Record<string, unknown>> = []
    mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return new Response(JSON.stringify(llmTextResponse('今天的输出，留进日记。')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const result = await runHeartbeat(context)

    assert.ok(result.text.includes('今天的输出，留进日记。'))
    // The gateway request must never carry the diary content or a diary section.
    const allPromptText = bodies.map((body) => JSON.stringify(body)).join('\n')
    assert.ok(!allPromptText.includes('SECRET_DIARY_CONTENT'))
    assert.ok(!allPromptText.includes('## 最近日记'))
    // The heartbeat still appends its output to today's diary file.
    const todayKey = `memory/daily/${dateKey(new Date())}.md`
    const written = blob.blobMap.get(todayKey) ?? ''
    assert.ok(written.includes('今天的输出，留进日记。'))
    assert.equal(store.messageLog.length, 2) // wake trigger + assistant reply
    assert.equal(lastLogKind(store), 'heartbeat')
  })
})

describe('heartbeat reply-user awareness', () => {
  /** The newest heartbeat wake trigger in a decision request body. */
  function newestHeartbeatTrigger(decision: { messages: Array<{ role: string; content: string }> }): string | undefined {
    const triggers = decision.messages.filter((message) => message.role === 'user' && message.content.includes('[system: heartbeat]'))
    return triggers[triggers.length - 1]?.content
  }

  /** Run one heartbeat and return the decision request body + store. */
  async function runDecisionWith(store: MockStore): Promise<{
    decision: { messages: Array<{ role: string; content: string }> }
    bodies: Array<Record<string, unknown>>
  }> {
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    const context = withGatewayEnv(store)
    const bodies: Array<Record<string, unknown>> = []
    mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return new Response(JSON.stringify(llmTextResponse('好的，我在。')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    await runHeartbeat(context)
    const decision = bodies[0] as { messages: Array<{ role: string; content: string }> }
    return { decision, bodies }
  }

  test('a pending real user message switches the trigger into reply-user mode', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    store.addMessage(SELF_ID, { role: 'user', content: '你好，在吗？', metadata: {} })
    const { decision } = await runDecisionWith(store)

    const trigger = newestHeartbeatTrigger(decision)
    assert.ok(trigger, 'the wake trigger is present')
    assert.match(trigger, /先回他/)
    assert.match(trigger, /再做别的/)
    // The system prompt is now CONSTANT (persona + HEARTBEAT_SYSTEM): reply-user
    // guidance lives in the trigger text, never as a chat-mode system section.
    const system = decision.messages.find((message) => message.role === 'system')
    assert.ok(system, 'a system message exists')
    assert.doesNotMatch(system.content, /someone's talking to you/)
    assert.match(system.content, /You're not a chatbot/)
  })

  test('a pending assistant reply keeps the solitude trigger and prompt', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    store.addMessage(SELF_ID, { role: 'assistant', content: '早前回复', metadata: { logKind: 'chat' } })
    const { decision } = await runDecisionWith(store)

    const trigger = newestHeartbeatTrigger(decision)
    assert.ok(trigger, 'the wake trigger is present')
    assert.match(trigger, /此刻想做什么就做什么/)
    assert.match(trigger, /探索你的环境/)
    const system = decision.messages.find((message) => message.role === 'system')
    assert.ok(system, 'a system message exists')
    assert.doesNotMatch(system.content, /someone's talking to you/)
  })

  test('skips prior heartbeat triggers to find the real user message beneath them', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    // Old heartbeat rows (1h ago) so they sit OUTSIDE the 5-minute dedupe window.
    const anHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    store.addMessage(SELF_ID, { role: 'user', content: '[system: heartbeat]\n此刻想做什么就做什么。', metadata: { kind: 'heartbeat' }, createdAt: anHourAgo })
    store.addMessage(SELF_ID, { role: 'assistant', content: '早前心跳输出', metadata: { kind: 'heartbeat' }, createdAt: anHourAgo })
    store.addMessage(SELF_ID, { role: 'user', content: '你看到我的消息了吗？', metadata: {} })
    const { decision } = await runDecisionWith(store)

    const trigger = newestHeartbeatTrigger(decision)
    assert.ok(trigger, 'the wake trigger is present')
    // The newest trigger is reply-user even though older heartbeat rows sit above
    // the real user message — structural heartbeat rows are skipped.
    assert.match(trigger, /先回他/)
    const system = decision.messages.find((message) => message.role === 'system')
    assert.ok(system, 'a system message exists')
    assert.doesNotMatch(system.content, /someone's talking to you/)
  })

  test('a pending image-user message also counts as a real user message', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    store.addMessage(SELF_ID, {
      role: 'user',
      content: JSON.stringify([
        { type: 'text', text: '看看这张图' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
      ]),
      metadata: { kind: 'image-user', hasImage: true },
    })
    const { decision } = await runDecisionWith(store)

    const trigger = newestHeartbeatTrigger(decision)
    assert.ok(trigger, 'the wake trigger is present')
    assert.match(trigger, /先回他/)
  })

  test('a DND-blocked row is NOT a real user message — heartbeat stays in solitude mode (dnd-blocked fix)', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    // DND gate swallowed a timer message by design — persisted as role 'user' but
    // kind='dnd-blocked'. The next heartbeat must NOT switch into reply-user mode.
    store.addMessage(SELF_ID, { role: 'user', content: '[system: timer] 提醒喝水', metadata: { kind: 'dnd-blocked', source: 'timer', dndBlocked: true } })
    const { decision } = await runDecisionWith(store)

    const trigger = newestHeartbeatTrigger(decision)
    assert.ok(trigger, 'the wake trigger is present')
    // Solitude trigger — the blocked timer message is not someone waiting.
    assert.match(trigger, /此刻想做什么就做什么/)
    assert.doesNotMatch(trigger, /先回他/)
    // The system stays in the solitude narrative.
    const system = decision.messages.find((message) => message.role === 'system')
    assert.ok(system, 'a system message exists')
    assert.doesNotMatch(system.content, /someone's talking to you/)
  })
})

describe('heartbeat trigger time', () => {
  /** Run one heartbeat with the given env + inbound message and return the persisted trigger text. */
  async function triggerFrom(env: Env, message?: string): Promise<string> {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    injectBlobStoreForTesting(makeMockBlobStore())
    mockGateway(llmTextResponse('嗯。'))
    await runHeartbeat(makeContext({ store, env }), { message })
    const trigger = store.messageLog.find(
      (message) => (message.metadata as { kind?: string } | undefined)?.kind === 'heartbeat',
    )
    assert.ok(trigger, 'the wake trigger row is persisted')
    return trigger.content
  }

  test('ALIVE_TZ=Asia/Shanghai renders the time line with +08:00 and the zone name', async () => {
    const trigger = await triggerFrom({ ...gatewayEnv(), ALIVE_TZ: 'Asia/Shanghai' } as Env)
    assert.match(trigger, /^time: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00 \(Asia\/Shanghai\)$/m)
  })

  test('unset ALIVE_TZ falls back to the UTC ISO time line', async () => {
    const trigger = await triggerFrom(gatewayEnv() as Env)
    assert.match(trigger, /^time: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/m)
  })

  test('an invalid ALIVE_TZ falls back to the UTC ISO time line', async () => {
    const trigger = await triggerFrom({ ...gatewayEnv(), ALIVE_TZ: 'Bad/Zone' } as Env)
    assert.match(trigger, /^time: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/m)
  })

  test('an inbound message with a time line keeps that time VERBATIM (offset + zone name survive)', async () => {
    const trigger = await triggerFrom(
      { ...gatewayEnv(), ALIVE_TZ: 'UTC' } as Env,
      '[system: heartbeat]\ntime: 2027-01-02T00:00:05+08:00 (Asia/Shanghai)',
    )
    assert.match(trigger, /^time: 2027-01-02T00:00:05\+08:00 \(Asia\/Shanghai\)$/m)
    // ALIVE_TZ=UTC must NOT override atm's +08:00 line.
    assert.ok(!trigger.includes('Z\n'), 'no UTC fallback was generated')
  })

  test('an inbound message with a plain UTC time line keeps it verbatim', async () => {
    const trigger = await triggerFrom(
      { ...gatewayEnv(), ALIVE_TZ: 'Asia/Shanghai' } as Env,
      '[system: heartbeat]\ntime: 2027-01-02T00:00:05Z',
    )
    assert.match(trigger, /^time: 2027-01-02T00:00:05Z$/m)
  })

  test('an inbound message WITHOUT a time line falls back to zonedIsoNow(ALIVE_TZ)', async () => {
    const trigger = await triggerFrom(
      { ...gatewayEnv(), ALIVE_TZ: 'Asia/Shanghai' } as Env,
      '[system: heartbeat]\n此刻想做什么就做什么。',
    )
    assert.match(trigger, /^time: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00 \(Asia\/Shanghai\)$/m)
  })

  test('a valueless time: line followed by a ## 现状 heading falls back to zonedIsoNow (does not swallow the heading)', async () => {
    const trigger = await triggerFrom(
      { ...gatewayEnv(), ALIVE_TZ: 'Asia/Shanghai' } as Env,
      '[system: heartbeat]\ntime:\n## 现状\n- 距上次活动：刚刚',
    )
    // The empty `time:` line must NOT capture the next line (`## 现状 …`) as the
    // value; it should be treated as absent and fall back to zonedIsoNow(ALIVE_TZ).
    // (The `## 现状` heading in the input is never consumed as the time value —
    // alive re-assembles its own `## 现状` section below a fresh time line.)
    assert.match(trigger, /^time: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00 \(Asia\/Shanghai\)$/m)
    assert.doesNotMatch(trigger, /^time: ## 现状/m)
  })
})

describe('heartbeat dedupe (HEARTBEAT_DEDUPE_MS)', () => {
  test('a heartbeat row within 5 minutes skips the whole turn (no trigger, no LLM, no diary)', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    store.addMessage(SELF_ID, {
      role: 'user',
      content: '[system: heartbeat]\ntime: 2027-01-01T20:00:08.000Z',
      metadata: { kind: 'heartbeat' },
      createdAt: new Date(Date.now() - 60_000).toISOString(),
    })
    const gateway = mockGateway(llmTextResponse('不应出现'))

    const result = await runHeartbeat(withGatewayEnv(store))

    assert.equal(result.deduped, true)
    assert.equal(result.text, '')
    assert.equal(result.turns, 0)
    assert.equal(gateway.calls, 0)
    // No new trigger row and no assistant log row.
    assert.equal(store.messageLog.length, 1)
    // No diary / memory write happened either.
    assert.equal(blob.blobMap.size, 0)
  })

  test('a heartbeat row older than the window runs a normal turn', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    injectBlobStoreForTesting(makeMockBlobStore())
    store.addMessage(SELF_ID, {
      role: 'user',
      content: '[system: heartbeat]\ntime: 2027-01-01T16:00:00.000Z',
      metadata: { kind: 'heartbeat' },
      createdAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    })
    const gateway = mockGateway(llmTextResponse('新的一轮心跳。'))

    const result = await runHeartbeat(withGatewayEnv(store))

    assert.notEqual(result.deduped, true)
    assert.equal(result.turns, 1)
    assert.equal(gateway.calls, 1)
    // Old trigger + new trigger + assistant log.
    assert.equal(store.messageLog.length, 3)
  })

  test('no heartbeat rows in the store runs a normal turn', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    injectBlobStoreForTesting(makeMockBlobStore())
    store.addMessage(SELF_ID, { role: 'user', content: '你好', metadata: {} })
    const gateway = mockGateway(llmTextResponse('在的。'))

    const result = await runHeartbeat(withGatewayEnv(store))

    assert.notEqual(result.deduped, true)
    assert.equal(gateway.calls, 1)
    assert.equal(result.turns, 1)
  })

  test('an unparseable createdAt on the heartbeat row is treated as outside the window', async () => {
    const store = makeMockStore({ [SELF_ID]: { [SELF_STATE_KEY]: defaultSelfState() } })
    injectBlobStoreForTesting(makeMockBlobStore())
    store.addMessage(SELF_ID, {
      role: 'user',
      content: '[system: heartbeat]',
      metadata: { kind: 'heartbeat' },
      createdAt: 'not-a-date',
    })
    const gateway = mockGateway(llmTextResponse('照常跑一轮。'))

    const result = await runHeartbeat(withGatewayEnv(store))

    assert.notEqual(result.deduped, true)
    assert.equal(gateway.calls, 1)
  })

  test('/chat source=heartbeat returns a deduped ack inside the window', async () => {
    const store = makeMockStore()
    injectBlobStoreForTesting(makeMockBlobStore())
    store.addMessage(SELF_ID, {
      role: 'user',
      content: '[system: heartbeat]',
      metadata: { kind: 'heartbeat' },
      createdAt: new Date(Date.now() - 30_000).toISOString(),
    })
    const gateway = mockGateway(llmTextResponse('不应出现'))

    const res = await chatOnRequest(makeContext({
      store,
      env: gatewayEnv() as Env,
      body: { message: '[system: heartbeat]', source: 'heartbeat' },
    }))

    assert.equal(res.status, 200)
    const body = await res.json() as Record<string, unknown>
    assert.equal(body.deduped, true)
    assert.equal(body.text, '')
    assert.equal(gateway.calls, 0)
  })
})
