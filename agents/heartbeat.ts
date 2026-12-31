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
  SELF_ID,
  STORE_READ_LIMIT,
  nowIso,
  resolveMaxTools,
  resolveTurnTimeoutMs,
  type DeliverFile,
  type MakersContext,
} from './_shared.ts'
import { type ChatResult } from './_llm.ts'
import { TURN_ACTIVE_MS, chatCompletionWithVisionFallback } from './chat.ts'
import { buildPersona, humanNowText, readTimeZone } from './_persona.ts'
import { prompt, replacePrompt } from './_prompts.ts'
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
  type ActiveTurn,
} from './_memory.ts'
import { buildToolsAsync, formatDeclinedContent } from './_tools.ts'
import { snapshotWorkspaceToBlob, workspaceRoot } from './_workspace-tools.ts'

/**
 * Tool-call budget for one heartbeat. Loose enough for a real working step
 * (e.g. a small sandbox project), still smaller than interactive chat because
 * no one is watching — the persona reminds it to be sparing on heartbeats.
 * The whole turn is also bounded by a wall-clock budget so sandbox time stays
 * short: `ALIVE_TURN_TIMEOUT_MS` if set (0 = unlimited), else the default
 * `PLAY_TURN_TIMEOUT_MS` (100s).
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
  /**
   * Blob files the agent chose to deliver to the user this turn (via
   * `send_file_to_user`), in call order. The /chat heartbeat JSON response
   * surfaces them here with their `/file?key=…` download URL.
   */
  files?: DeliverFile[]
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
 * format from alive-timekit-mcp, a gentle system nudge rather than a message to reply to.
 *
 * The full heartbeat system prompt (speaking-style demo + these semantics + the
 * "只属于你的现实" list + the solitude framing + the history-marker explanation)
 * lives in `prompts.json` under `HEARTBEAT_SYSTEM`, with an in-code fallback in
 * `_prompts.ts`. It is read at module load and assembled with the persona as
 * `PERSONA_HEAD\n\nHEARTBEAT_SYSTEM`.
 */
export const HEARTBEAT_SYSTEM = prompt('HEARTBEAT_SYSTEM')

/**
 * Reply-user trigger text: the heartbeat wakes into a real user message that has
 * not been answered yet, so it must talk like a chat turn (no diary, no
 * wandering). Lives in `prompts.json` under `HEARTBEAT_REPLY_USER`.
 */
const REPLY_USER_TRIGGER_OPENING = prompt('HEARTBEAT_REPLY_USER')

/** Solitude trigger text (unchanged behaviour when nobody is waiting). Lives in
 * `prompts.json` under `HEARTBEAT_SOLITUDE`. */
const SOLITUDE_TRIGGER_OPENING = prompt('HEARTBEAT_SOLITUDE')

/**
 * Build the heartbeat trigger message. It mimics the alive-timekit-mcp inbound wire format
 * (`[system: heartbeat]` + a `time:` line) so every wake reads the same way,
 * then appends the mode-specific guidance. In reply-user mode the opening line
 * switches to "answer the person waiting" and the closing guidance tells the AI
 * to talk rather than act alone; otherwise the solitude narrative is preserved.
 * The time/last-activity values are filled through `$TIME` / `$LAST_ACTIVITY`
 * placeholders defined in `prompts.json`.
 */
function buildHeartbeatTrigger(state: AgentState, replyMode: boolean): string {
  const opening = replyMode ? REPLY_USER_TRIGGER_OPENING : SOLITUDE_TRIGGER_OPENING
  const trigger = [
    '[system: heartbeat]',
    'time: $TIME',
    '',
    '## 现状',
    '- 距上次活动：$LAST_ACTIVITY',
    '',
    opening,
  ].join('\n')
  return replacePrompt(trigger, {
    TIME: nowIso(),
    LAST_ACTIVITY: timeAgo(state.lastActivityAt),
  })
}

/**
 * True when the most recent non-structural store row is a REAL user message
 * (someone is waiting for a reply). Heartbeat wake triggers (kind:'heartbeat')
 * and compact summaries (kind:'summary') are skipped — they are system
 * structural rows, not user behaviour. DND-blocked rows (kind:'dnd-blocked')
 * are skipped too: a DND gate swallowed that message by design — it is not a
 * real user waiting, so a heartbeat must NOT switch into reply-user mode (the
 * blocked message is handled on the next real user turn instead). An
 * image-bearing user row (kind:'image-user') counts as a real user message. A
 * read failure degrades to `false` (keep the solitude behaviour).
 */
async function hasPendingUserMessage(context: MakersContext, conversationId: string): Promise<boolean> {
  if (!context.store) return false
  try {
    const messages = await context.store.getMessages({ conversationId, limit: STORE_READ_LIMIT, order: 'desc' })
    for (const message of messages) {
      const kind = (message.metadata as { kind?: unknown } | undefined)?.kind
      if (kind === 'heartbeat' || kind === 'summary' || kind === 'dnd-blocked') continue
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

  // Heartbeat is multimodal-capable like chat: image-user rows from past chats
  // are restored as real `image_url` content parts so a vision-capable model
  // sees the pictures. If the gateway rejects image input (vision-less model),
  // `chatCompletionWithVisionFallback` degrades the retry to text — no base64
  // ever reaches a model that cannot see.
  const history = await loadMessages(context, conversationId)

  // Whole-turn wall-clock budget (ALIVE_TURN_TIMEOUT_MS): undefined means
  // UNLIMITED — no wall-clock abort is armed, the turn is bounded only by the
  // tool-count budget (ALIVE_MAX_TOOLS) + the platform's ~30min ceiling. A
  // positive value aborts the LLM loop at that budget and when the platform
  // signal fires. The same signal is threaded into the tool registry so tool
  // execution is also abortable; with no budget, sandbox commands clamp only to
  // their own [1,300]s range (deadlineAt is undefined) — never to a wall clock.
  const controller = new AbortController()
  const turnBudget = resolveTurnTimeoutMs(context)
  const timer = turnBudget === undefined ? undefined : setTimeout(() => controller.abort(), turnBudget)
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
    deadlineAt: turnBudget === undefined ? undefined : Date.now() + turnBudget,
    onWorkspaceTool: () => {
      workspaceToolCalled = true
    },
  })

  // `ALIVE_MAX_TOOLS` budget: 0 disables tools entirely — pass `tools: []` so a
  // pure-text heartbeat never sends any tool definition to the gateway (parity
  // with chat's JSON + streaming paths).
  const maxTools = resolveMaxTools(context)

  let result: ChatResult
  // Feature ②: mark the turn active so a concurrent user chat message queues
  // instead of forking a competing turn (cleared in the finally below).
  const activeMarker: ActiveTurn = { startedAt: Date.now(), expiresAt: Date.now() + TURN_ACTIVE_MS }
  await setActiveTurn(context, conversationId, activeMarker)
  try {
    result = await chatCompletionWithVisionFallback({
      context,
      conversationId,
      messages: [
        {
          role: 'system',
          content: `${persona}\n\n${HEARTBEAT_SYSTEM}`,
        },
        ...history,
      ],
      tools: maxTools === 0 ? [] : tools.definitions,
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
    if (timer !== undefined) clearTimeout(timer)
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
      files: result.files,
    }
  }

  // P3-9: distinguish "the tools ran but no final words came out" (usually a
  // budget/timeout-shaped close) from "nothing was even thought" — the latter
  // keeps the quiet resting line, the former explains that work happened.
  const entry =
    text ||
    (toolCount > 0 ? '（这轮做了一些事，但最终没有留下文字。）' : '这一刻我什么也没想留下，只是路过。')
  await appendLog(context, conversationId, { kind: 'heartbeat', text: entry }, { source: 'heartbeat' })
  await appendDailySafe(context, entry)

  return {
    text: entry,
    turns: result.turns,
    toolCount,
    touchedSandbox,
    savedFiles,
    now: nowIso(),
    files: result.files,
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