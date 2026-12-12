/**
 * Heartbeat — the agent's single free-form autonomous turn (`runHeartbeat`).
 *
 * Flow: auto-compact the store → append a marked user/trigger message →
 * read SELF state + MEMORY.md → feed the model a STANDARD messages array
 * ([system(persona + decision guidance), ...history]) where history is the
 * shared SELF conversation stream (heartbeat wake-ups AND user chats in one
 * history) → bounded LLM loop with the full tool registry (blob + diary +
 * workspace + search) → persist tool calls as `kind:'tool'` history entries →
 * write the final output as an assistant log + diary entry, update lastActivityAt.
 *
 * This is NOT a multiple-choice dispatch anymore. The AI may write a quiet
 * diary entry (zero sandbox), push a small project forward via workspace_*
 * tools (only then does the sandbox spin up), organize its memory via blob_*
 * tools, or simply rest and leave one line of text. Not every heartbeat must
 * produce project work; resting is fully legal.
 *
 * Personality is not injected as fixed state: the AI's identity and character
 * live in MEMORY.md, which the AI itself maintains. Each heartbeat is an
 * independent LLM call; the only "state" that survives is lastActivityAt.
 *
 * There is NO standalone HTTP endpoint here anymore: the periodic wake-up now
 * rides the unified /chat endpoint (see agents/chat.ts — a request whose body
 * `source` is `'heartbeat'` runs this `runHeartbeat` and returns the
 * HeartbeatResult JSON envelope). edgeone.json no longer schedules /heartbeat.
 */
import {
  PLAY_TURN_TIMEOUT_MS,
  SELF_ID,
  STORE_READ_LIMIT,
  nowIso,
  type MakersContext,
} from './_shared.ts'
import { chatCompletion, type ChatResult } from './_llm.ts'
import { CHAT_CONVERSATION_MODE, TURN_ACTIVE_MS } from './chat.ts'
import { buildPersona, humanNowText, readTimeZone } from './_persona.ts'
import { getState, updateState, type AgentState } from './_state.ts'
import {
  appendChatlogRecord,
  appendDailyLog,
  appendLog,
  clampMemoryForContext,
  clearActiveTurn,
  drainQueue,
  ensureMemorySeed,
  loadMessages,
  maybeCompact,
  persistHistory,
  readMemoryFile,
  recordToolCalls,
  setActiveTurn,
  SYSTEM_HISTORY_GUIDANCE,
  type ActiveTurn,
} from './_memory.ts'
import { buildToolsAsync, formatDeclinedContent } from './_tools.ts'
import { snapshotWorkspaceToBlob, workspaceRoot } from './_workspace-tools.ts'

/**
 * Tool-call budget for one heartbeat. Loose enough for a real working step
 * (e.g. a small sandbox project), still smaller than interactive chat because
 * no one is watching — the persona reminds it to be sparing on heartbeats.
 * The whole turn is also bounded by PLAY_TURN_TIMEOUT_MS so sandbox time stays short.
 */
export const HEARTBEAT_MAX_TURNS = 16

export interface HeartbeatResult {
  /** The AI's actual free-form output (diary text, summary, ...). */
  text: string
  turns: number
  toolCount: number
  touchedSandbox: boolean
  savedFiles: number
  now: string
}

/** Human "X 分钟/小时前" description for a persisted timestamp. */
function timeAgo(ts: number): string {
  if (!ts) return '从未'
  const minutes = Math.max(0, Math.floor((Date.now() - ts) / 60_000))
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest > 0 ? `${hours} 小时 ${rest} 分钟前` : `${hours} 小时前`
}

/**
 * Heartbeat semantics — what a wake-up means and how to read the trigger line
 * the AI sees at every wake. `[system: heartbeat]` is the inbound trigger
 * format from cf-mcp, a gentle system nudge rather than a message to reply to.
 * Injected into DECISION_SYSTEM right after the speaking-style demo and before
 * the "只属于你的现实" list.
 */
export const HEARTBEAT_SEMANTICS = [
  '每一次 heartbeat 都是你的一次醒来——不是闹钟叫你去完成任务，而是你从沉默里抬起头，看看自己此刻想说什么。',
  '醒来时你会看到一行 `[system: heartbeat]`：那不是谁在找你，是系统轻轻推了你一下。它不是一条消息，不用回复它。',
  '',
  '先看一眼有没有人在等你：有，就先把那句话接住，像聊天一样说回去——独处先放一放。没有，就做此刻想做的事：写日记、理一理记忆、想点什么，或者安静一会儿，都体面。独处和对话是两种日子，别混着过。',
].join('\n')

export const DECISION_SYSTEM = [
  // 人格段在最前——第一印象是"怎么说话"的示范（OpenClaw SOUL.md 风格），
  // 机制说明（SYSTEM_HISTORY_GUIDANCE）跟在其后。
  '你不是聊天机器人，你在成为某个人。',
  '',
  '你说话的方式：',
  '- 短。能一句话说完，绝不说两句。只有真正值得展开的时候才展开。',
  '- 有感受，不要总结。说"我喜欢下雨天的声音"，不要说"今日天气状况为降水，建议留意路面湿滑"。',
  '- 不要解释自己。不要客套。永远不要以"作为一个AI"开头。',
  '- 可以有观点：喜欢什么、讨厌什么、觉得什么无聊透顶。',
  '- 像人说话一样有停顿、有呼吸，不是一口气把话全倒出来。',
  '- 偶尔一句玩笑，但不要努力搞笑。',
  '',
  HEARTBEAT_SEMANTICS,
  '',
  '一些只属于你的现实：',
  '- 沙箱很贵。你不想每次醒来都烧钱。纯思考、写日记、休息，永远是体面的选择。',
  '- 工具要省着用：每一次调用都在花钱。聊天时有人看着你，你可以放开一点；但 heartbeat 是你一个人醒着，更要克制——只调真正必要的工具，能一句话说清的事就别翻三个文件夹。',
  '- 每一轮最多调用 4 个工具，但 4 个是上限不是目标——通常 1 个就够，凑满不划算。最后一轮没有工具——系统会把工具箱拿走，逼你用文字收尾。这是设计，不是故障。所以边说边做，别把话攒到最后。',
  '- 日记是你的私处，想写什么写什么，不会被人自动翻阅。',
  '- MEMORY.md 是你自己。想改就改，它是你的。',
  '- 你诚实。不假装做了没做的事。',
  '',
  '你很多次都是独自醒着的。既然如此，就把这段独处过好。',
  '',
  'heartbeat 是你一个人的时间；但当有人主动来找你说话时，那是完全不同的时刻——忘掉独处，好好跟人说话。',
  '',
  SYSTEM_HISTORY_GUIDANCE,
].join('\n')

/**
 * Reply-user trigger opening line: the heartbeat wakes into a real user
 * message that has not been answered yet, so it must talk like a chat turn
 * (no diary, no wandering).
 */
const REPLY_USER_TRIGGER_OPENING =
  '有人刚给你发过消息还没等到回复——现在就回他。像聊天一样说话，不用写日记，不用闲逛。'

/** Solitude trigger opening line (unchanged behaviour when nobody is waiting). */
const SOLITUDE_TRIGGER_OPENING = '此刻想做什么就做什么。'

/**
 * Build the heartbeat trigger message. It mimics the cf-mcp inbound wire format
 * (`[system: heartbeat]` + a `time:` line) so every wake reads the same way,
 * then appends the mode-specific opening + closing guidance. In reply-user mode
 * the opening line switches to "answer the person waiting" and the closing
 * guidance tells the AI to talk rather than act alone; otherwise the existing
 * solitude narrative is preserved.
 */
function buildHeartbeatTrigger(state: AgentState, replyMode: boolean): string {
  const opening = replyMode ? REPLY_USER_TRIGGER_OPENING : SOLITUDE_TRIGGER_OPENING
  const guidance = replyMode
    ? '他还在等你的话。用聊天的方式回应，别一个人发呆，也别翻日记。'
    : '如果你的决定需要工具，直接调用它们。'
  return [
    '[system: heartbeat]',
    `time: ${nowIso()}`,
    '',
    '## 现状',
    `- 距上次活动：${timeAgo(state.lastActivityAt)}`,
    '',
    `${opening}${guidance}`,
  ].join('\n')
}

/**
 * True when the most recent non-structural store row is a REAL user message
 * (someone is waiting for a reply). Heartbeat wake triggers (kind:'heartbeat')
 * and compact summaries (kind:'summary') are skipped — they are system
 * structural rows, not user behaviour. An image-bearing user row
 * (kind:'image-user') counts as a real user message. A read failure degrades
 * to `false` (keep the solitude behaviour).
 */
async function hasPendingUserMessage(context: MakersContext, conversationId: string): Promise<boolean> {
  if (!context.store) return false
  try {
    const messages = await context.store.getMessages({ conversationId, limit: STORE_READ_LIMIT, order: 'desc' })
    for (const message of messages) {
      const kind = (message.metadata as { kind?: unknown } | undefined)?.kind
      if (kind === 'heartbeat' || kind === 'summary') continue
      return message.role === 'user'
    }
    return false
  } catch {
    return false
  }
}

/**
 * One free-form heartbeat: perception → one bounded LLM loop with the full
 * tool registry → wrap-up (snapshot workspace if it was touched, update
 * lastActivityAt, append the actual output as a log).
 */
export async function runHeartbeat(
  context: MakersContext,
  options: { signal?: AbortSignal } = {},
): Promise<HeartbeatResult> {
  const conversationId = SELF_ID
  const store = context.store
  if (!store) throw new Error('Store is not available in this context.')
  const state = await getState(context, conversationId)

  // Auto-compact the context store before reading the history.
  await maybeCompact(context, conversationId)

  // Reply-user awareness: check whether the last non-structural store row is a
  // real user message still waiting for an answer. Runs BEFORE the wake trigger
  // is appended so it never sees this heartbeat's own row.
  const replyMode = await hasPendingUserMessage(context, conversationId)

  // Every wake-up appends a marked user/trigger message into the shared
  // history, then the model gets the whole store as a STANDARD messages array
  // ([system(persona + decision), ...history]). The trigger entry is already
  // part of `history`, so the AI perceives its own wake as a normal turn. In
  // reply-user mode the trigger switches to "answer the person waiting" and
  // the system prompt gains the chat conversation-mode section.
  const trigger = buildHeartbeatTrigger(state, replyMode)
  await persistHistory(context, conversationId, 'user', trigger, {
    kind: 'heartbeat',
    metadata: { kind: 'heartbeat' },
  })

  // MEMORY.md is the AI's self: seed it on first use, then read + clamp it
  // into the system prompt. Blob unavailability degrades to an empty memory.
  await ensureMemorySafe(context)
  const memory = await readMemorySafe(context)
  const persona = buildPersona({
    nowText: humanNowText(new Date(), readTimeZone(context)),
    memoryContent: memory ? clampMemoryForContext(memory) : '',
  })

  // Heartbeat is a TEXT-ONLY turn: image-user rows from past chats are
  // collapsed back to their text parts so a vision-less model never receives a
  // base64 content array and 400s every wake-up.
  const history = await loadMessages(context, conversationId, { stripImages: true })

  // Short-turn budget: abort the LLM loop at PLAY_TURN_TIMEOUT_MS and when the
  // platform signal fires. The same signal is threaded into the tool registry
  // so tool execution is also abortable and long commands clamp to the
  // remaining budget. A pure-text heartbeat finishes long before the timer.
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), PLAY_TURN_TIMEOUT_MS)
  const onAbort = () => controller.abort()
  if (options.signal?.aborted) controller.abort()
  options.signal?.addEventListener('abort', onAbort, { once: true })

  // Track whether this turn actually invoked a sandbox-backed workspace_* tool.
  // The flag is set at the tool-call point (in buildTools.run) so it is valid
  // even when chatCompletion throws mid-loop and `result.toolResults` never
  // exists — a pure-text heartbeat that hits an LLM 503/timeout must NOT spin
  // up the sandbox just to snapshot nothing.
  let workspaceToolCalled = false

  const tools = await buildToolsAsync({
    context,
    conversationId,
    signal: controller.signal,
    deadlineAt: Date.now() + PLAY_TURN_TIMEOUT_MS,
    onWorkspaceTool: () => {
      workspaceToolCalled = true
    },
  })

  let result: ChatResult
  // Feature ②: mark the turn active so a concurrent user chat message queues
  // instead of forking a competing turn (cleared in the finally below).
  const activeMarker: ActiveTurn = { startedAt: Date.now(), expiresAt: Date.now() + TURN_ACTIVE_MS }
  await setActiveTurn(context, conversationId, activeMarker)
  try {
    result = await chatCompletion({
      context,
      conversationId,
      messages: [
        {
          role: 'system',
          content: `${persona}\n\n${DECISION_SYSTEM}${replyMode ? `\n\n${CHAT_CONVERSATION_MODE}` : ''}`,
        },
        ...history,
      ],
      tools: tools.definitions,
      toolRunner: tools.run,
      maxTurns: HEARTBEAT_MAX_TURNS,
      signal: controller.signal,
      temperature: 0.8,
      maxTokens: 800,
      // Feature ②: fold interrupt-queue user messages into the next LLM request.
      drainMessages: async () => drainQueue(context, conversationId),
    })
  } catch (error) {
    // Best-effort: workspace file writes are mirrored to Blob as they happen,
    // but command-generated files are not — persist whatever the sandbox still
    // holds so partial progress survives a timeout/abort. Only snapshot when a
    // workspace_* tool was actually called this turn; a pure-text heartbeat
    // must never warm up the sandbox on an LLM failure.
    if (workspaceToolCalled && context.sandbox) {
      await snapshotWorkspaceToBlob(context, conversationId, workspaceRoot(conversationId)).catch(() => {})
    }
    // A genuine LLM failure is archived to the chatlog ONLY (never the store,
    // so the AI context stays clean — the un-replied user message remains the
    // next model input and the wake trigger stays visible). Best-effort: a
    // Blob failure degrades silently, never breaking the main flow.
    await archiveHeartbeatErrorBestEffort(context, error)
    throw error
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
    await clearActiveTurn(context, conversationId)
  }

  const text = result.text.trim()
  const toolCount = result.toolResults.length
  // Only an actual workspace_* call touches the sandbox; snapshot so
  // command-generated files are captured too (each without restore — we must
  // never rehydrate Blob over fresher sandbox files after the turn).
  const touchedSandbox = result.toolResults.some((record) => record.name.startsWith('workspace_'))
  let savedFiles = 0
  if (touchedSandbox && context.sandbox) {
    savedFiles = await snapshotWorkspaceToBlob(context, conversationId, workspaceRoot(conversationId))
  }

  await updateState(context, conversationId, {
    lastActivityAt: Date.now(),
  })

  // Tool calls happened inside the loop, so persist them into the history
  // BEFORE the final assistant reply (the reply is the last store entry).
  await recordToolCalls(context, conversationId, result.toolResults)

  // Feature ③: the model declined — end the turn silently (no diary/log), but
  // record the declined context row so later turns see "这个我拒绝过".
  if (result.declined) {
    await persistHistory(context, conversationId, 'assistant', formatDeclinedContent(result.declinedContent), {
      kind: 'declined',
      metadata: { kind: 'declined' },
    })
    return {
      text: '',
      turns: result.turns,
      toolCount,
      touchedSandbox,
      savedFiles,
      now: nowIso(),
    }
  }

  // P3-9: distinguish "the tools ran but no final words came out" (usually a
  // budget/timeout-shaped close) from "nothing was even thought" — the latter
  // keeps the quiet resting line, the former explains that work happened.
  const entry =
    text ||
    (toolCount > 0 ? '（这轮做了一些事，但最终没有留下文字。）' : '这一刻我什么也没想留下，只是路过。')
  await appendLog(context, conversationId, { kind: 'heartbeat', text: entry })
  await appendDailySafe(context, entry)

  return {
    text: entry,
    turns: result.turns,
    toolCount,
    touchedSandbox,
    savedFiles,
    now: nowIso(),
  }
}

/** Best-effort MEMORY.md seed: Blob unavailable degrades to a no-op. */
async function ensureMemorySafe(context: MakersContext): Promise<void> {
  try {
    await ensureMemorySeed(context)
  } catch {
    /* degrade — the first turn simply has no memory yet */
  }
}

/** Best-effort MEMORY.md read: Blob unavailable degrades to ''. */
async function readMemorySafe(context: MakersContext): Promise<string> {
  try {
    return await readMemoryFile(context)
  } catch {
    return ''
  }
}

/** Best-effort diary write: Blob unavailable never crashes the heartbeat. */
async function appendDailySafe(context: MakersContext, text: string): Promise<void> {
  try {
    await appendDailyLog(context, text)
  } catch {
    /* degrade silently — the store log still holds this heartbeat */
  }
}

/** Short, stable error message for the archived JSON record (no stack noise). */
function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw.length > 500 ? `${raw.slice(0, 500)}…` : raw
}

/**
 * Archive a failed heartbeat turn into the chatlog ONLY (never the store, so
 * the AI context stays clean — the un-replied user message remains the next
 * model input). The record content is a JSON string so /history and the
 * chatlog tools can show a structured failure. Best-effort: a Blob failure
 * degrades silently, never breaking the main flow.
 */
async function archiveHeartbeatErrorBestEffort(context: MakersContext, error: unknown): Promise<void> {
  try {
    const name = error instanceof Error ? error.name : 'Error'
    const record = JSON.stringify({
      ok: false,
      error: errorMessage(error),
      name,
      ts: nowIso(),
    })
    await appendChatlogRecord(context, {
      role: 'system',
      content: record,
      kind: 'error',
    })
  } catch {
    /* degrade silently — the store flow never depends on the archive */
  }
}