/**
 * POST /chat — conversation endpoint with SSE streaming (typewriter effect).
 *
 * Flow (streaming, the default): append user message → build a persona (wall
 * clock + MEMORY.md "self") → feed the model a STANDARD messages array
 * ([system(persona), ...history] from the store via `loadMessages`) → run a
 * bounded loop of `streamChatCompletion` rounds (AI Gateway `stream: true`).
 * Every text delta is emitted as an SSE `ai_response` event while the full text
 * accumulates; each `reasoning_content` delta (DeepSeek thinking) is emitted as
 * a separate `reasoning_delta` event for the client to fold/show. When the
 * model requests tool calls, the stream does NOT degrade: the accumulated
 * `tool_call` / `tool_result` progress is emitted as SSE events, the results
 * are appended to the message array, and the next `streamChatCompletion` round
 * continues streaming the final answer (`streamed:true` throughout). After the
 * last round the assistant reply is persisted (store + chatlog archive).
 *
 * Images: the request body may carry `images: string[]` (base64 `data:` URLs).
 * They are assembled into an OpenAI multimodal content array
 * (`[{ type:'text', text }, { type:'image_url', ... }]`) and persisted to
 * history as a JSON string with `metadata.kind:'image-user'`, so later turns
 * replay the picture to vision-capable models.
 *
 * Files: the request body may also carry `files: []` (data URLs or
 * `{ name, type, data }`), persisted to the conversation-scoped blob under
 * `uploads/`. `images` and `files` MAY arrive together: the frontend sends each
 * raster image in both arrays (vision + blob copy) and an SVG as a file plus a
 * rasterized PNG. The text part of the content array carries the message AND
 * the file reference lines, and the `image-user` row's metadata keeps the file
 * metadata.
 *
 * Vision degradation: `@makers/deepseek-v4-flash` may not support image input.
 * If the gateway rejects the multimodal request with a 400 whose text mentions
 * image/vision/multimodal, the turn is retried ONCE without images: the system
 * prompt gains `VISION_UNSUPPORTED_NOTE` and every content array is stripped
 * back to text. A non-image 400 is thrown as-is.
 *
 * Tool streaming: chat keeps the FULL tool registry (blob + diary + chatlog +
 * workspace + search, same as heartbeat) so the agent can still act while
 * chatting. Tool execution never crashes the turn: a throwing tool becomes
 * `{ isError: true }` (rule #11), its content is clamped for the model budget,
 * and the loop is bounded by `CHAT_MAX_TURNS`.
 *
 * JSON compat: `?stream=false` (query) or `{ "stream": false }` (body) returns
 * the original one-shot JSON envelope via `runChat`.
 */
import {
  CHAT_TIMEOUT_MESSAGE,
  SELF_ID,
  STORE_READ_LIMIT,
  TOOL_RESULT_CONTEXT_BUDGET,
  ValidationError,
  asMakersContext,
  clampText,
  createSSEResponse,
  errorResponse,
  jsonOk,
  levenshtein,
  nowIso,
  requireAuth,
  resolveConversationId,
  resolveMaxTools,
  resolveTurnTimeoutMs,
  safeSegment,
  sseDone,
  sseEvent,
  type DeliverFile,
  type MakersContext,
  type StoreMessage,
} from './_shared.ts'
import {
  chatCompletion,
  degradeVisionMessages,
  isVisionUnsupportedError,
  safeParseArguments,
  streamChatCompletion,
  toolResultContent,
  truncatedToolsNote,
  TOOL_ONLY_REPLY_NOTE,
  type LlmContent,
  type LlmContentPart,
  type LlmMessage,
  type LlmToolCall,
  type ToolRunRecord,
} from './_llm.ts'
import { buildPersona, humanNowText, readTimeZone } from './_persona.ts'
import { prompt, replacePrompt } from './_prompts.ts'
import {
  appendChatlogRecord,
  clampMemoryForContext,
  clearActiveTurn,
  drainQueue,
  ensureMemorySeed,
  enqueueMessage,
  getActiveTurn,
  isFileUserMessage,
  isImageUserMessage,
  loadMessages,
  persistHistory,
  readMemoryFile,
  recordToolCalls,
  setActiveTurn,
  type ActiveTurn,
} from './_memory.ts'
import { buildTools, buildToolsAsync, formatDeclinedContent } from './_tools.ts'
import { decodeDataUrl, writeBlobBytes } from './_blob-tools.ts'
import { isSourceBlocked, resolveRequestSource, sourceFromBody, type DndSource } from './_dnd.ts'
import { runHeartbeat } from './heartbeat.ts'
import { updateState } from './_state.ts'

// Generous budget for interactive chat: the user is present and can stop the
// turn, so a long working session (e.g. sandbox exploration) is allowed.
// The persona/memory still tells it to be sparing — see HEARTBEAT_SYSTEM.
const CHAT_MAX_TURNS = 32
/** Tools shape with zero definitions — used on the final turn so the model can't
 * request tools and MUST answer in words. `run` is unreachable (the gateway
 * sees no tool definitions) but kept for type compatibility. */
const EMPTY_TOOLS: ReturnType<typeof buildTools> = {
  definitions: [],
  run: () => {
    throw new Error('EMPTY_TOOLS.run should never be called')
  },
}
const CHAT_TEMPERATURE = 0.7
const CHAT_MAX_TOKENS = 600
/** Tool-result characters sent back to the model (same budget as `_llm`'s clamp). */
const MODEL_TOOL_RESULT_MAX = 4_000
/** Tool-result characters surfaced in the `tool_result` SSE event (frontend fold). */
const CLIENT_TOOL_RESULT_MAX = 600
/** How many LLM attempts per turn: 1 normal + 1 vision-degraded retry max. */
const MAX_VISION_ATTEMPTS = 2
/**
 * Max images accepted per chat turn. Aligned with the frontend
 * `MAX_ATTACHMENTS = 4`: one attachment contributes AT MOST one image entry
 * (raster image → images[] + files[]; SVG → files[] + rasterized PNG in
 * images[]; plain file → files[] only), so 4 attachments can never exceed 4
 * images.
 */
const MAX_IMAGES_PER_REQUEST = 4
/** Max decoded size per image (4MB — a base64 string of ~5.6M chars). */
const MAX_IMAGE_BYTES = 4 * 1024 * 1024
/** Every image must be a local `data:image/...;base64,...` URL. L-7: only
 * raster formats the gateway/models support (png|jpe?g|gif|webp) are accepted —
 * non-bitmap MIME types like `image/svg+xml` are rejected to match the media
 * helpers in `_blob-tools.ts`. */
const IMAGE_DATA_URL_RE = /^data:image\/(png|jpe?g|gif|webp);base64,/i

/**
 * Max files accepted per chat turn. Arbitrary files (md, pdf, zip, csv,
 * binaries, …) are stored to the conversation-scoped blob and only their
 * metadata reaches the model. Kept in parity with `MAX_IMAGES_PER_REQUEST`
 * (= frontend `MAX_ATTACHMENTS = 4`): raster images are ALSO stored as files
 * (blob copy) and SVG attachments are stored as a file plus a rasterized
 * image, so one attachment yields at most one entry per array.
 */
const MAX_FILES_PER_REQUEST = 4
/** Max decoded size per uploaded file (4MB — same as the image limit; a base64
 * string of ~5.6M chars). Kept in parity with `MAX_IMAGE_BYTES` so one upload
 * policy applies to every carrier. */
const MAX_FILE_BYTES = 4 * 1024 * 1024
/** Conversation-scoped blob directory holding user uploads (under
 * `projects/<convId>/` via `scopedBlobKey`). */
const UPLOAD_DIR = 'uploads'

/**
 * Chat-only system-prompt section: "someone is talking to you right now".
 * Injected right AFTER the persona (the history-marker explanation is embedded
 * at the end of the section) — it is the first read on the current situation,
 * so the model never confuses an interactive chat turn with a heartbeat's
 * private solitude. Heartbeat's `HEARTBEAT_SYSTEM` deliberately does NOT carry
 * this block (it keeps its "每一次 heartbeat 都是你的一次醒来" solitude
 * narrative). The section is an attitude demonstration (OpenClaw SOUL.md
 * spirit) rather than a fill-in-the-blank question template: commit to a take,
 * skip the pleasantries, stay terse, call out nonsense — and prefer curiosity
 * over tools.
 *
 * The text lives in `prompts.json` under `CHAT_MODE` (which already embeds the
 * history-marker explanation); the fallback copy is kept in `_prompts.ts` so an
 * unmodified repo behaves identically with or without the JSON file.
 */
const CHAT_MODE_SYSTEM = (): string => prompt('CHAT_MODE')

/**
 * Wall-clock budget for ONE interactive chat turn is configured by
 * `ALIVE_TURN_TIMEOUT_MS` (resolved by `resolveTurnTimeoutMs`, shared with
 * heartbeat): a positive integer bounds the whole turn; `0` means UNLIMITED — no
 * wall-clock abort is armed and only the tool-count budget + the platform ceiling
 * bound it; unset/invalid falls back to the default `PLAY_TURN_TIMEOUT_MS` (100s)
 * so an unconfigured deployment still bounds spend. Tests inject a tiny
 * `timeoutMs` seam to exercise the expiry path.
 */

/**
 * User-message merge window (feature ①): a new message B is only considered a
 * resend/correction of the previous user message A when A arrived within this
 * window. Injectable — tests pass a short value, never a real 30s sleep.
 */
export const MESSAGE_MERGE_WINDOW_MS = 30_000

/**
 * How long an AI turn stays "active" (feature ②): while a turn is running, a new
 * non-merge user message is QUEUED instead of starting a competing turn. Covers
 * the full chat wall-clock budget so the flag never expires mid-turn.
 */
export const TURN_ACTIVE_MS = 120_000

/** User-facing message when a message was queued mid-turn (feature ②). */
export const QUEUED_MESSAGE = '已在AI当前轮中插话，会在下一次思考时处理'

/** Levenshtein threshold for a "similar resend" (typo-fixed retype). */
const MERGE_LEVENSHTEIN_MAX = 2
/** Relative length-difference threshold for a "similar resend". */
const MERGE_LEN_RATIO_MAX = 0.3
/** Absolute short-fragment threshold (习惯性补字). */
const MERGE_FRAGMENT_LEN_MAX = 3
/** Relative short-fragment threshold (习惯性补字). */
const MERGE_FRAGMENT_RATIO_MAX = 0.3

/**
 * Pure merge detector (feature ①). Compares the previous user message `aText`
 * (arrived at `aTsMs`) against the incoming `bText` (arrived at `bTsMs`):
 * - `'replace'`  — a similar resend / typo-fixed retype: B replaces A, one answer.
 * - `'fragment'` — a short habitual correction fragment: B is archived only,
 *                  the AI answers A once.
 * - `null`       — a genuinely new message: B gets its own turn.
 * The time window is injectable (`windowMs`, defaults to `MESSAGE_MERGE_WINDOW_MS`).
 */
export function detectMessageMerge(
  aText: string,
  bText: string,
  aTsMs: number,
  bTsMs: number,
  windowMs: number = MESSAGE_MERGE_WINDOW_MS,
): 'replace' | 'fragment' | null {
  const a = aText.trim()
  const b = bText.trim()
  if (!a || !b) return null
  if (bTsMs - aTsMs > windowMs) return null
  const maxLen = Math.max(a.length, b.length)
  // "Similar resend" = either a tiny absolute edit distance (≤2 chars) OR a
  // tiny RELATIVE edit distance (≤30% of the longer text). The relative branch
  // catches long messages with a few corrections; it is a CONTENT measure, not
  // a bare length difference — two unrelated same-length messages (e.g. two
  // different questions) must never merge.
  const similar =
    levenshtein(b, a) <= MERGE_LEVENSHTEIN_MAX ||
    (maxLen > 0 && levenshtein(b, a) / maxLen <= MERGE_LEN_RATIO_MAX)
  if (similar) return 'replace'
  const fragment =
    b.length <= MERGE_FRAGMENT_LEN_MAX || (a.length > 0 && b.length / a.length <= MERGE_FRAGMENT_RATIO_MAX)
  if (fragment) return 'fragment'
  return null
}

/**
 * Combine the external request signal with a wall-clock turn budget (P2-3).
 * The returned signal aborts when EITHER the client disconnects or the budget
 * expires; `expired()` distinguishes the two so callers can surface a clear
 * "这条请求跑太久了" error instead of a silent client-style abort. Both signals
 * are listened to, so the request `signal` keeps passing through unchanged.
 *
 * `timeoutMs` is an injectable test seam. Pass `undefined` (from
 * `resolveTurnTimeoutMs` when ALIVE_TURN_TIMEOUT_MS is unset/0/invalid) for an
 * UNLIMITED wall-clock budget: no timer is armed, so `expired()` stays false
 * forever and only the external signal aborts. There is intentionally NO default
 * value — a `timeoutMs` of `undefined` means unlimited, never a silent fallback.
 */
export function createTurnBudget(
  external: AbortSignal | undefined,
  timeoutMs: number | undefined,
): {
  signal: AbortSignal
  expired: () => boolean
  dispose: () => void
} {
  const controller = new AbortController()
  let expired = false
  const timer =
    timeoutMs === undefined ? undefined : setTimeout(() => {
      expired = true
      controller.abort()
    }, timeoutMs)
  const onAbort = () => controller.abort()
  if (external?.aborted) controller.abort()
  external?.addEventListener('abort', onAbort, { once: true })
  return {
    signal: controller.signal,
    expired: () => expired,
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer)
      external?.removeEventListener('abort', onAbort)
    },
  }
}

/** AbortError carrying the user-facing wall-clock message (P2-3). errorResponse
 * (JSON) and the SSE transport both surface descriptive abort messages. */
function chatTimeoutError(): Error {
  const error = new Error(CHAT_TIMEOUT_MESSAGE)
  error.name = 'AbortError'
  return error
}

export interface ChatTurnOptions {
  message: string
  /** Base64 `data:` image URLs to send as OpenAI `image_url` content parts. */
  images?: string[]
  /**
   * Arbitrary files (non-image) to store into the conversation-scoped blob.
   * Each entry is either a base64 `data:<mime>;base64,...` URL or an object
   * `{ name?, type?, data: <data-url> }`. Files are persisted to the blob and
   * only their metadata (blob key, mime, size, name) reaches the model.
   */
  files?: ChatFileInput[]
  conversationId?: string
  signal?: AbortSignal
  /**
   * Wall-clock budget for one turn in ms. Internal/test seam — the endpoint
   * never sets it (the real budget comes from `ALIVE_TURN_TIMEOUT_MS`). When
   * passed, it TAKES PRIORITY over the env budget so tests can inject a tiny
   * value to exercise the expiry path deterministically.
   */
  timeoutMs?: number
}

/**
 * A single arbitrary-file upload accepted by `/chat`. The `data` field is a
 * base64 `data:<mime>;base64,...` URL; `name` and `type` are optional hints the
 * caller may supply (used for the stored filename and metadata).
 */
export type ChatFileInput =
  | string
  | { name?: string; type?: string; data: string }

/** Persisted metadata for one uploaded file, surfaced to the model. */
export interface UploadedFile {
  /** Conversation-scoped blob key (relative, e.g. `uploads/<ts>-<name>`). */
  key: string
  /** Original filename (sanitized), or a generated fallback. */
  name: string
  /** MIME type from the data URL, or `application/octet-stream`. */
  mime: string
  /** Decoded byte size. */
  size: number
}

export type ChatResult = {
  reply: string
  conversationId: string
  now: string
  /** True when the message was queued mid-turn (feature ②) — no turn ran. */
  queued?: boolean
  /** User-facing queue notice (feature ②). */
  message?: string
  /** True when the model declined to answer (feature ③) — no assistant text. */
  declined?: boolean
  /**
   * False when the model declined (the frontend surfaces "no reply" instead of
   * an error); absent/true otherwise. Mirrors the SSE `declined` event.
   */
  replied?: boolean
  /**
   * Blob files the agent chose to deliver to the user this turn (via
   * `send_file_to_user`), in call order. The non-streaming /chat response
   * surfaces them here with their `/file?key=…` download URL.
   */
  files?: DeliverFile[]
}

export async function runChat(
  context: MakersContext,
  options: ChatTurnOptions,
): Promise<ChatResult> {
  const { message, images: imagesOption = [], files: filesOption = [], conversationId: conversationIdOption, signal, timeoutMs } = options
  const images = validateImages(imagesOption.filter(isNonEmptyString))
  const files = await validateAndStoreFiles(context, filesOption)
  const hasImages = images.length > 0
  const hasFiles = files.length > 0
  const conversationId = conversationIdOption?.trim() || SELF_ID
  if (!message.trim() && !hasImages && !hasFiles) throw new Error('message is required and must not be empty.')

  const store = context.store
  if (!store) throw new Error('Store is not available in this context.')

  // Feature ① + ②: merge a resend/correction, or queue a mid-turn interrupt.
  // The store is only touched here when a real new turn should start.
  const disposition = await handleIncomingUserMessage(context, conversationId, message, images, files)
  if (disposition.action === 'queued') {
    return { reply: '', conversationId, now: nowIso(), queued: true, message: QUEUED_MESSAGE }
  }

  // The persona is just the wall clock + MEMORY.md (the AI's self). Seeding +
  // reading MEMORY.md is best-effort so a Blob-less first turn still works.
  const memory = await readMemoryWithSeedSafe(context)
  const persona = buildPersona({
    nowText: humanNowText(new Date(), readTimeZone(context)),
    memoryContent: memory ? clampMemoryForContext(memory) : '',
  })

  // History as a real messages array — the store already contains the new user
  // message (appended/handled above), so it flows to the model as its own entry.
  const history = await loadMessages(context, conversationId)

  // Wall-clock budget for the whole turn (P2-3): independent of the client's
  // request signal so a tool-heavy loop cannot run forever; the timeout aborts
  // the internal signal and surfaces CHAT_TIMEOUT_MESSAGE instead of a silent
  // client-style abort. `ALIVE_TURN_TIMEOUT_MS` sets the budget: a positive
  // value bounds the whole turn, `0` means UNLIMITED (no wall-clock abort —
  // only the tool-count budget and the platform ceiling bound it), and unset/
  // invalid falls back to the default `PLAY_TURN_TIMEOUT_MS` (100s). An
  // explicitly passed `timeoutMs` (test-only seam) takes priority over the env.
  const budgetMs = timeoutMs ?? resolveTurnTimeoutMs(context)
  const budget = createTurnBudget(signal, budgetMs)
  const tools = await buildToolsAsync({
    context,
    conversationId,
    signal: budget.signal,
    // C1: bound the workspace commands to this turn's wall-clock budget too,
    // matching the heartbeat path (a long build must never overshoot the turn).
    // With an unlimited budget (undefined) commands clamp only to [1,300]s.
    deadlineAt: budgetMs === undefined ? undefined : Date.now() + budgetMs,
  })
  const baseMessages: LlmMessage[] = [
    { role: 'system', content: `${persona}\n\n${CHAT_MODE_SYSTEM()}` },
    ...history,
  ]
  // Feature ②: mark the turn active so a concurrent user message queues instead
  // of forking a competing turn. Cleared in the finally below.
  await setActiveTurn(context, conversationId, activeTurnMarker())
  // Operator-configurable per-round tool budget (chat + heartbeat share it via
  // `ALIVE_MAX_TOOLS`). 0 disables tools entirely: pass `tools: []` so the model
  // is a pure text responder (no tool definitions reach the gateway).
  const maxTools = resolveMaxTools(context)
  try {
    const result = await chatCompletionWithVisionFallback(
      {
        context,
        conversationId,
        messages: baseMessages,
        tools: maxTools === 0 ? [] : tools.definitions,
        toolRunner: tools.run,
        maxTurns: CHAT_MAX_TURNS,
        signal: budget.signal,
        temperature: CHAT_TEMPERATURE,
        maxTokens: CHAT_MAX_TOKENS,
        // JSON path mirrors the streaming path: keep every intermediate sentence
        // and give a neutral note to a tool-only round instead of an empty reply.
        accumulateText: true,
        // Feature ②: fold interrupt-queue user messages into the next LLM request.
        drainMessages: async () => drainQueue(context, conversationId),
      },
    )

    // Feature ③: the model declined — end the turn with a context row, no text.
    if (result.declined) {
      await persistHistory(context, conversationId, 'assistant', formatDeclinedContent(result.declinedContent), {
        kind: 'declined',
        metadata: { kind: 'declined' },
      })
      return { reply: '', conversationId, now: nowIso(), declined: true, replied: false, files: result.files }
    }

    // Persist the per-round timeline into the chatlog archive. Chat respects the
    // TRUE event order (思考 → 工具 → 思考 → 工具 → 回答): every intermediate round
    // archives its own thinking as a chatlog-only assistant record (never the
    // store), tool records carry the round's `turn`, and the final reply closes
    // the turn sequence. The store itself stays unchanged — same tool rows + one
    // final assistant reply as before; turn/reasoning travel only in JSON records.
    const turnRecords = result.turnRecords
    const lastTurn = turnRecords.length > 0 ? (turnRecords[turnRecords.length - 1]?.turn ?? 1) : 1
    for (const record of turnRecords) {
      const hasContent = record.text.trim().length > 0
      const hasReasoning = typeof record.reasoning === 'string' && record.reasoning.trim().length > 0
      // Intermediate rounds: archive the round's thinking/prose with its turn
      // (chatlog only). The last round is written once below with the full reply.
      if (record.turn < lastTurn && (hasContent || hasReasoning)) {
        await archiveChatlogBestEffort(context, {
          role: 'assistant',
          content: record.text.trim(),
          kind: 'assistant',
          reasoningContent: hasReasoning ? (record.reasoning as string).trim() : undefined,
          turn: record.turn,
        })
      }
      if (record.toolResults.length > 0) {
        await recordToolCalls(context, conversationId, record.toolResults, { turn: record.turn })
      }
    }

    const lastReasoning = turnRecords.length > 0 ? turnRecords[turnRecords.length - 1]?.reasoning : undefined
    const reply = result.text.trim() || '（模型没有输出正文）'
    await persistHistory(context, conversationId, 'assistant', reply, {
      reasoningContent: lastReasoning?.trim() || undefined,
      turn: lastTurn,
    })

    return { reply, conversationId, now: nowIso(), files: result.files }
  } catch (error) {
    if (budget.expired()) throw chatTimeoutError()
    // A genuine LLM failure (retries exhausted, gateway 5xx, network) is
    // archived to the chatlog so the user can see it in /history; a user
    // abort / wall-clock timeout never archives.
    if (!isAbortError(error)) await archiveChatErrorBestEffort(context, error)
    throw error
  } finally {
    budget.dispose()
    await clearActiveTurn(context, conversationId)
  }
}

/**
 * Run `chatCompletion`, retrying once WITHOUT images when the gateway rejects
 * them. Exported so the heartbeat turn (`agents/heartbeat.ts`) shares the exact
 * same vision-degradation path as interactive chat.
 */
export async function chatCompletionWithVisionFallback(
  options: Parameters<typeof chatCompletion>[0],
): Promise<Awaited<ReturnType<typeof chatCompletion>>> {
  try {
    return await chatCompletion(options)
  } catch (error) {
    // Vision degradation fires for BOTH user-sent images AND tool-produced
    // media (blob_read/workspace_read `asMedia`): the retry strips image parts
    // from every message AND composes tool results with media dropped.
    if (isVisionUnsupportedError(error)) {
      return await chatCompletion({
        ...options,
        messages: degradeVisionMessages(options.messages),
        stripToolMedia: true,
      })
    }
    throw error
  }
}

/**
 * Producer/consumer bridge between `streamChatCompletion`'s `onDelta` /
 * `onReasoning` callbacks (plain functions — they cannot `yield`) and the
 * async-generator of SSE frames. `push` never blocks the producer; `next`
 * resolves as soon as a frame is available or the producer closes. Each frame
 * is tagged so the drain loop can distinguish final `ai_response` text from
 * `reasoning_delta` (thinking) frames without losing their relative order.
 */
type StreamFrame = { kind: 'content'; text: string } | { kind: 'reasoning'; text: string }

class DeltaBuffer {
  private queue: StreamFrame[] = []
  private resolver: (() => void) | null = null
  private closed = false

  push(frame: StreamFrame): void {
    this.queue.push(frame)
    this.signal()
  }

  close(): void {
    this.closed = true
    this.signal()
  }

  private signal(): void {
    if (this.resolver) {
      const resolver = this.resolver
      this.resolver = null
      resolver()
    }
  }

  async next(): Promise<{ done: true } | { done: false; value: StreamFrame }> {
    while (this.queue.length === 0) {
      if (this.closed) return { done: true }
      await new Promise<void>((resolve) => {
        this.resolver = resolve
      })
    }
    const value = this.queue.shift()
    if (value === undefined) return { done: true }
    return { done: false, value }
  }
}

/**
 * Async-generator of SSE frames for the streaming path. Shared setup with the
 * blocking `runChat`, then the multi-round `streamChatTurn` loop: live text
 * deltas (`streamed:true`), `reasoning_delta` thinking, and — when the model
 * acts — `tool_call` / `tool_result` progress events with the answer continuing
 * to stream. The full assistant reply is ALWAYS persisted so history stays
 * complete regardless of whether tools ran.
 *
 * Vision degradation applies here too: when the gateway rejects the image
 * request, the whole turn is retried once with images stripped and the system
 * note appended before any event is emitted.
 */
async function* chatStreamGenerator(
  context: MakersContext,
  options: ChatTurnOptions,
): AsyncGenerator<string> {
  const { message, images: imagesOption = [], files: filesOption = [], conversationId: conversationIdOption, signal, timeoutMs } = options
  const images = validateImages(imagesOption.filter(isNonEmptyString))
  const files = await validateAndStoreFiles(context, filesOption)
  const hasImages = images.length > 0
  const conversationId = conversationIdOption?.trim() || SELF_ID
  if (!message.trim() && !hasImages && files.length === 0) throw new Error('message is required and must not be empty.')
  if (!context.store) throw new Error('Store is not available in this context.')

  // Feature ① + ②: merge a resend/correction, or queue a mid-turn interrupt.
  const disposition = await handleIncomingUserMessage(context, conversationId, message, images, files)
  if (disposition.action === 'queued') {
    yield sseEvent({ type: 'queued', content: QUEUED_MESSAGE })
    yield sseDone()
    return
  }

  const memory = await readMemoryWithSeedSafe(context)
  const persona = buildPersona({
    nowText: humanNowText(new Date(), readTimeZone(context)),
    memoryContent: memory ? clampMemoryForContext(memory) : '',
  })
  const history = await loadMessages(context, conversationId)
  const messages: LlmMessage[] = [
    { role: 'system', content: `${persona}\n\n${CHAT_MODE_SYSTEM()}` },
    ...history,
  ]
  // Wall-clock budget for the whole turn (P2-3): independent of the client's
  // request signal so a tool-heavy streaming loop cannot run forever; on
  // expiry the descriptive CHAT_TIMEOUT_MESSAGE error replaces a silent abort.
  // `ALIVE_TURN_TIMEOUT_MS` sets the budget (positive bounds the whole turn;
  // unset/invalid falls back to PLAY_TURN_TIMEOUT_MS; 0 = UNLIMITED). An
  // explicitly passed `timeoutMs` (test-only seam) takes priority over the env.
  const budgetMs = timeoutMs ?? resolveTurnTimeoutMs(context)
  const budget = createTurnBudget(signal, budgetMs)
  const tools = await buildToolsAsync({
    context,
    conversationId,
    signal: budget.signal,
    // C1: bound workspace commands to this turn's wall-clock budget.
    deadlineAt: budgetMs === undefined ? undefined : Date.now() + budgetMs,
  })
  // Feature ②: mark the turn active (queued interrupts join the next LLM request).
  await setActiveTurn(context, conversationId, activeTurnMarker())

  try {
    for (let attempt = 1; attempt <= MAX_VISION_ATTEMPTS; attempt += 1) {
      try {
        yield* streamChatTurn(context, conversationId, attempt === 1 ? messages : degradeVisionMessages(messages), tools, budget.signal)
        return
      } catch (error) {
        // Only retry when the gateway says the model cannot see. We do NOT gate
        // on `hasImages` (the request-start snapshot): a mid-turn queued image can
        // enter after that snapshot, and `degradeVisionMessages` is idempotent —
        // `MAX_VISION_ATTEMPTS` still caps the retries at 2.
        if (attempt >= MAX_VISION_ATTEMPTS || !isVisionUnsupportedError(error)) throw error
      }
    }
  } catch (error) {
    if (budget.expired()) throw chatTimeoutError()
    // Genuine LLM failure (retries exhausted, gateway 5xx, network): archive to
    // the chatlog so the user can see it in /history; a user abort / wall-clock
    // timeout never archives. The error still propagates to the SSE transport.
    if (!isAbortError(error)) await archiveChatErrorBestEffort(context, error)
    throw error
  } finally {
    budget.dispose()
    await clearActiveTurn(context, conversationId)
  }
}

/** Abort error helper for tool-loop checkpoints (silenced by the SSE transport). */
function abortError(): Error {
  const abort = new Error('Aborted')
  abort.name = 'AbortError'
  return abort
}

/**
 * Emit a `file` SSE event per delivered blob file (in call order), just before
 * [DONE]. Each carries the download URL (`/file?key=…`) the frontend hits to
 * fetch / inline the file, plus the key/name/mime/size the deliver carried and,
 * when the agent supplied one, the `description` note (P2-3).
 */
function* emitDeliverFiles(files: DeliverFile[]): Generator<string> {
  for (const file of files) {
    yield sseEvent({
      type: 'file',
      key: file.key,
      name: file.name,
      mime: file.mime,
      size: file.size,
      ...(file.description ? { description: file.description } : {}),
      url: `/file?key=${encodeURIComponent(file.key)}`,
    })
  }
}

/**
 * Drive ONE streaming LLM round: buffer `onDelta`/`onReasoning` frames into SSE
 * events as they decode (typewriter), and collect any model-requested tool
 * calls from the accumulated `tool_calls` deltas. The gateway stream runs in a
 * side task because callbacks cannot `yield`; the returned generator drains the
 * buffer while the stream is still producing. Returns the accumulated text and
 * the complete tool calls via `yield*`'s return value; throws the stream error
 * (if any) after draining so `createSSEResponse` maps it to `error_message`.
 */
async function* streamOneTurn(
  context: MakersContext,
  conversationId: string,
  messages: LlmMessage[],
  tools: ReturnType<typeof buildTools>,
  signal: AbortSignal | undefined,
): AsyncGenerator<string, { fullText: string; reasoning: string; toolCalls: LlmToolCall[] }> {
  const buffer = new DeltaBuffer()
  let streamError: unknown = null
  let toolCalls: LlmToolCall[] = []
  // DeepSeek thinking accumulates locally so the turn can persist it later —
  // reasoning still streams live to the client as reasoning_delta events.
  let reasoningText = ''
  const streamTask = (async () => {
    try {
      await streamChatCompletion({
        context,
        conversationId,
        messages,
        tools: tools.definitions,
        signal,
        temperature: CHAT_TEMPERATURE,
        maxTokens: CHAT_MAX_TOKENS,
        onDelta: (delta) => buffer.push({ kind: 'content', text: delta }),
        onReasoning: (reasoning) => {
          reasoningText += reasoning
          buffer.push({ kind: 'reasoning', text: reasoning })
        },
        onToolCalls: (calls) => {
          toolCalls = calls
        },
      })
    } catch (error) {
      streamError = error
    } finally {
      buffer.close()
    }
  })()

  let fullText = ''
  for (;;) {
    const frame = await buffer.next()
    if (frame.done) break
    if (frame.value.kind === 'reasoning') {
      // DeepSeek thinking: a separate event the frontend can fold/show above
      // the answer bubble. The reasoning also accumulates for the archive.
      yield sseEvent({ type: 'reasoning_delta', content: frame.value.text })
    } else {
      fullText += frame.value.text
      yield sseEvent({ type: 'ai_response', content: frame.value.text, streamed: true })
    }
  }
  await streamTask
  if (streamError) throw streamError
  return { fullText, reasoning: reasoningText, toolCalls }
}

/**
 * Full streaming turn: a bounded loop of `streamOneTurn` rounds. When a round
 * ends with model-requested tool calls, the tools are executed (each emitting a
 * `tool_call` progress event then a clamped `tool_result` event), the assistant
 * tool_calls message + `role:'tool'` results are appended, and the next round
 * streams again — so the reply stays `streamed:true` the whole way. The full
 * assistant reply and every tool record are persisted before `[DONE]`.
 *
 * Persistence follows the REAL timeline: each round that thought archives its
 * OWN reasoning as a chatlog-only assistant record (turn = the round) BEFORE its
 * tool records (which carry the same turn), and the final answer closes the
 * sequence. Reasoning is split per round — never concatenated into one record —
 * so `/history` can interleave 思考 → 工具 → 思考 → 工具 → 回答. The context store
 * is untouched by this refactor: it still receives the same tool rows + the one
 * final assistant reply; turn/reasoning travel only inside JSON chatlog records.
 */
async function* streamChatTurn(
  context: MakersContext,
  conversationId: string,
  messages: LlmMessage[],
  tools: ReturnType<typeof buildTools>,
  signal: AbortSignal | undefined,
): AsyncGenerator<string> {
  let current = messages
  // Every round's spoken text is preserved — assistant content is retained even
  // when a round ALSO requests tool calls (standard agent behaviour), so the
  // final reply never loses the intermediate half-sentences.
  const replyParts: string[] = []
  // Cumulative tool-result回填 budget (P1-2): results stop being回填 into
  // `current` once the total exceeds TOOL_RESULT_CONTEXT_BUDGET, and the turn
  // then winds down instead of starting another gateway request.
  let toolResultBytes = 0
  // Set true after a vision-unsupported 400: the same round is re-run with all
  // image parts stripped and any further tool media dropped, so the streamed
  // turn never 400-loops on a `blob_read asMedia` image.
  let stripToolMedia = false
  // Operator-configurable per-round tool budget (chat + heartbeat share it via
  // `ALIVE_MAX_TOOLS`). 0 disables tools: EMPTY_TOOLS (definitions: []) is used
  // for EVERY round so the model is a pure text responder.
  const maxTools = resolveMaxTools(context)
  // Blob files the agent asked to deliver this turn (via send_file_to_user),
  // in call order. Emitted as `file` SSE events just before [DONE].
  const delivered: DeliverFile[] = []

  for (let turn = 1; turn <= CHAT_MAX_TURNS; turn += 1) {
    if (signal?.aborted) throw abortError()
    // Feature ②: fold interrupt-queue user messages into THIS LLM request.
    const drained = await drainQueue(context, conversationId)
    if (drained.length > 0) current = [...current, ...drained]
    // Last round: tools are withheld so the model MUST answer in words — it
    // can't end the conversation with a tool call. (The persona/memory already
    // explains this so the model isn't surprised.) With tools disabled the
    // model never sees definitions on any round.
    const turnTools = maxTools === 0 || turn >= CHAT_MAX_TURNS ? EMPTY_TOOLS : tools
    let round: { fullText: string; reasoning: string; toolCalls: LlmToolCall[] }
    try {
      round = yield* streamOneTurn(context, conversationId, current, turnTools, signal)
    } catch (error) {
      // Vision degradation for tool-produced media: the gateway rejected the
      // image parts already in `current`. Strip them and retry THIS round once
      // (never a fresh turn — the tool work before it stays).
      if (!stripToolMedia && isVisionUnsupportedError(error)) {
        current = degradeVisionMessages(current)
        stripToolMedia = true
        round = yield* streamOneTurn(context, conversationId, current, turnTools, signal)
      } else {
        throw error
      }
    }
    const { fullText, reasoning, toolCalls } = round

    // Accumulate whatever the model said this round. An empty-text round (model
    // only emits tool_calls, no prose) must not affect later rounds.
    if (fullText.trim()) replyParts.push(fullText.trim())

    // No tool work left (or the final round withheld tools): this round produced
    // the final answer. Even if the model still returned tool_calls on the last
    // round, they are ignored — the turn must end in words.
    if (toolCalls.length === 0 || turn >= CHAT_MAX_TURNS) {
      const reply = replyParts.join('') || '（模型没有输出正文）'
      await persistHistory(context, conversationId, 'assistant', reply, {
        reasoningContent: reasoning.trim() || undefined,
        turn,
      })
      yield* emitDeliverFiles(delivered)
      yield sseDone()
      return
    }

    // The model wants to ACT. Record the tool_calls on the assistant message,
    // execute each call (never crashing the turn — a throwing tool becomes an
    // `isError` result), emit progress events, and feed the results back.
    // Per-round cap (P1-1): the assistant message and the execution loop share
    // the SAME truncated array so a round requesting more than MAX_TOOLS_PER_TURN
    // tools never leaves dangling tool_calls on the wire.
    const callsToRun = toolCalls.slice(0, resolveMaxTools(context))
    current = [...current, { role: 'assistant', content: fullText, tool_calls: callsToRun }]
    const roundToolResults: ToolRunRecord[] = []
    let budgetExceeded = false
    for (const call of callsToRun) {
      if (signal?.aborted) throw abortError()
      const args = safeParseArguments(call.arguments)
      yield sseEvent({ type: 'tool_call', name: call.name, arguments: args })
      const result = await tools.run(call.name, args, signal).catch((error: unknown): {
        content: string
        isError: boolean
        declined?: boolean
        declineReason?: string
        deliverFile?: DeliverFile
      } => ({
        content: error instanceof Error ? `Tool error: ${error.message}` : `Tool error: ${String(error)}`,
        isError: true,
      }))
      // Feature ③: the model declined — end the turn, no assistant text.
      if (result.declined) {
        const declinedContent = formatDeclinedContent(result.declineReason)
        await persistHistory(context, conversationId, 'assistant', declinedContent, {
          kind: 'declined',
          metadata: { kind: 'declined' },
        })
        yield sseEvent({ type: 'declined', content: declinedContent })
        yield sseDone()
        return
      }
      // send_file_to_user: register the deliver intent; the file is served via
      // the `file` SSE events emitted just before [DONE] at the end of the turn.
      if (result.deliverFile) delivered.push(result.deliverFile)
      const modelText = clampText(result.content, MODEL_TOOL_RESULT_MAX)
      roundToolResults.push({
        name: call.name,
        args,
        isError: result.isError === true,
        content: modelText,
      })
      yield sseEvent({ type: 'tool_result', name: call.name, content: clampText(result.content, CLIENT_TOOL_RESULT_MAX) })
      if (!budgetExceeded && toolResultBytes + modelText.length > TOOL_RESULT_CONTEXT_BUDGET) {
        budgetExceeded = true
      }
      if (!budgetExceeded) {
        toolResultBytes += modelText.length
        current = [...current, {
          role: 'tool',
          tool_call_id: call.id,
          name: call.name,
          // A media-bearing result is composed into a multimodal content array
          // (same as the JSON path) so the streamed next round can see the image.
          // After a vision-unsupported 400 the media is dropped instead.
          content: toolResultContent(result, !stripToolMedia),
        }]
      }
    }
    // The 5th+ tool calls were cut this round — tell the model so it knows the
    // work was NOT done (P2-5). Only when a truncation actually happened.
    if (toolCalls.length > callsToRun.length) {
      current = [...current, truncatedToolsNote(resolveMaxTools(context), toolCalls.length)]
    }

    // Archive this round's own thinking/prose (chatlog-only, never the store)
    // BEFORE its tool records, all tagged with the same turn.
    if (fullText.trim() || reasoning.trim()) {
      await archiveChatlogBestEffort(context, {
        role: 'assistant',
        content: fullText.trim(),
        kind: 'assistant',
        reasoningContent: reasoning.trim() || undefined,
        turn,
      })
    }
    if (roundToolResults.length > 0) {
      await recordToolCalls(context, conversationId, roundToolResults, { turn })
    }

    // Context budget spent (P1-2): wind down now — this round's prose is the
    // final reply and no further gateway request is made. (Unlike the old
    // `turn >= CHAT_MAX_TURNS` tool-exhaustion branch, this IS reachable.)
    if (budgetExceeded) {
      const reply = replyParts.join('') || TOOL_ONLY_REPLY_NOTE
      await persistHistory(context, conversationId, 'assistant', reply, { turn })
      yield* emitDeliverFiles(delivered)
      yield sseDone()
      return
    }
  }

  // Unreachable in practice (an answer round returns above); kept for TS.
  const reply = replyParts.join('') || '（模型没有输出正文）'
  await persistHistory(context, conversationId, 'assistant', reply, { turn: CHAT_MAX_TURNS })
  yield sseDone()
}

/** Best-effort chatlog-only archive append: a Blob failure degrades silently. */
async function archiveChatlogBestEffort(
  context: MakersContext,
  entry: Parameters<typeof appendChatlogRecord>[1],
): Promise<void> {
  try {
    await appendChatlogRecord(context, entry)
  } catch {
    /* best-effort: the store/SSE flow never depends on the archive */
  }
}

/** Short, stable error summary for the archived failure record (~200 chars). */
function errorSummary(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw.length > 200 ? `${raw.slice(0, 200)}…` : raw
}

/**
 * Archive a failed LLM turn into the chatlog ONLY (never the store, so the AI
 * context stays clean — the user's real message remains the last model input).
 * Best-effort: a Blob failure degrades silently. Distinguishes a genuine LLM
 * failure from a user abort / wall-clock timeout (those never archive).
 */
async function archiveChatErrorBestEffort(context: MakersContext, error: unknown): Promise<void> {
  const summary = errorSummary(error)
  await archiveChatlogBestEffort(context, {
    role: 'system',
    content: `（这次回复失败了：${summary}。你的消息已收到，我下次醒来或你再来时会看到。）`,
    kind: 'error',
  })
}

/** True for user-initiated aborts (client disconnect) and wall-clock timeouts. */
function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

/** Best-effort MEMORY.md seed + read: Blob unavailable degrades to ''. */
async function readMemoryWithSeedSafe(context: MakersContext): Promise<string> {
  try {
    await ensureMemorySeed(context)
    return await readMemoryFile(context)
  } catch {
    return ''
  }
}

/**
 * Active-turn marker for feature ②: the turn is "active" for TURN_ACTIVE_MS
 * (matching the chat wall-clock budget), so an interrupt message arriving
 * mid-turn is queued instead of forking a competing turn.
 */
function activeTurnMarker(): ActiveTurn {
  const startedAt = Date.now()
  return { startedAt, expiresAt: startedAt + TURN_ACTIVE_MS }
}

/** Result of `handleIncomingUserMessage` (feature ① + ②). */
type IncomingUserDisposition =
  | { action: 'turn'; merged?: 'replace' | 'fragment' }
  | { action: 'queued' }

/**
 * Merge/queue entry point for an incoming chat message (features ① + ②).
 * Runs BEFORE the store write so the merge decision is race-free:
 * - a similar resend / short fragment merges into the previous user row (no new
 *   independent turn — the AI answers the merged message once);
 * - otherwise, when an AI turn is already active, the message is QUEUED and the
 *   current request returns without starting a turn (it joins the next LLM call);
 * - otherwise the message is persisted normally and a new turn starts.
 */
async function handleIncomingUserMessage(
  context: MakersContext,
  conversationId: string,
  message: string,
  images: string[],
  files: UploadedFile[],
  mergeWindowMs: number = MESSAGE_MERGE_WINDOW_MS,
): Promise<IncomingUserDisposition> {
  const disposition = await resolveIncomingUserMessage(context, conversationId, message, images, files, mergeWindowMs)
  // A real user message just arrived: record it as activity so the heartbeat
  // prompt's "time since last activity" reflects the conversation, not just
  // the last heartbeat completion. Best-effort: a missing/failing store must
  // never break the chat path.
  try {
    await updateState(context, conversationId, { lastActivityAt: Date.now() })
  } catch {
    /* best-effort */
  }
  return disposition
}

async function resolveIncomingUserMessage(
  context: MakersContext,
  conversationId: string,
  message: string,
  images: string[],
  files: UploadedFile[],
  mergeWindowMs: number = MESSAGE_MERGE_WINDOW_MS,
): Promise<IncomingUserDisposition> {
  // Only a plain-text message can be a resend/correction; an image-bearing or
  // file-bearing message is always a genuinely new turn (its payload is own).
  if (images.length === 0 && files.length === 0) {
    const merge = await detectMergeWithLastUser(context, conversationId, message, mergeWindowMs)
    if (merge === 'replace') {
      await applyMergeReplace(context, conversationId, message)
      return { action: 'turn', merged: 'replace' }
    }
    if (merge === 'fragment') {
      await archiveMergeFragment(context, conversationId, message)
      return { action: 'turn', merged: 'fragment' }
    }
  }
  // Not a merge: an active AI turn means the user interrupted — queue the
  // message so it joins the next LLM request instead of starting a new turn.
  // If the queue write fails (Blob unavailable), fall through to a new turn so
  // the message is never lost.
  const active = await getActiveTurn(context, conversationId)
  if (active && (await enqueueMessage(context, conversationId, message))) {
    return { action: 'queued' }
  }
  await persistUserMessage(context, conversationId, message, images, files)
  return { action: 'turn' }
}

/**
 * Persist the incoming chat turn as the history/archive user row. With images
 * the content is serialized to a JSON string (store is string-typed) and
 * tagged `metadata.kind:'image-user'` so `loadMessages` restores the content
 * array on later turns. With files the content is a text description of each
 * upload and tagged `metadata.kind:'file-user'` (plus the file metadata) so
 * `loadMessages` replays it as plain text for the model.
 */
async function persistUserMessage(
  context: MakersContext,
  conversationId: string,
  message: string,
  images: string[],
  files: UploadedFile[],
): Promise<void> {
  const content = buildUserContent(message, images, files)
  const storeContent = typeof content === 'string' ? content : JSON.stringify(content)
  const hasImages = images.length > 0
  const hasFiles = files.length > 0
  if (hasImages) {
    // Images + files together is legal: the content array carries the text +
    // image_url parts (with the file reference lines folded into the text
    // part), and the file metadata rides along so the row is self-describing.
    await persistHistory(context, conversationId, 'user', storeContent, {
      metadata: {
        kind: 'image-user',
        hasImage: true,
        ...(hasFiles ? { files: files.map((f) => ({ key: f.key, name: f.name, mime: f.mime, size: f.size })) } : {}),
      },
    })
    return
  }
  if (hasFiles) {
    await persistHistory(context, conversationId, 'user', storeContent, {
      kind: 'file-user',
      metadata: { kind: 'file-user', files: files.map((f) => ({ key: f.key, name: f.name, mime: f.mime, size: f.size })) },
    })
    return
  }
  await persistHistory(context, conversationId, 'user', storeContent)
}

/**
 * Detect whether the incoming `message` is a resend/correction of the last real
 * user message in the store (feature ①). Reads the newest page; the last
 * `role:'user'` row that is not a heartbeat trigger / compact summary / image
 * row is A. A row without a usable timestamp is treated as too old to merge.
 */
async function detectMergeWithLastUser(
  context: MakersContext,
  conversationId: string,
  message: string,
  windowMs: number,
): Promise<'replace' | 'fragment' | null> {
  const last = await findLastUserMessage(context, conversationId)
  if (!last || isImageUserMessage(last) || isFileUserMessage(last)) return null
  const ts = typeof last.createdAt === 'string' ? Date.parse(last.createdAt) : NaN
  if (!Number.isFinite(ts)) return null
  return detectMessageMerge(last.content, message, ts, Date.now(), windowMs)
}

/**
 * The most recent real user row (role:'user', not a heartbeat trigger / compact
 * summary / DND-blocked message). Used as merge candidate A. Store read
 * failures degrade to null.
 */
async function findLastUserMessage(
  context: MakersContext,
  conversationId: string,
): Promise<StoreMessage | null> {
  if (!context.store) return null
  try {
    const messages = await context.store.getMessages({
      conversationId,
      limit: STORE_READ_LIMIT,
      order: 'desc',
    })
    for (const message of messages) {
      if (message.role !== 'user') continue
      const kind = (message.metadata as { kind?: unknown } | undefined)?.kind
      if (kind === 'heartbeat' || kind === 'summary' || kind === 'dnd-blocked') continue
      return message
    }
  } catch {
    return null
  }
  return null
}

/**
 * Case 1 (replace): B is a similar resend / typo fix of A. A is archived as
 * `superseded:true` and removed from the store; B is written in its place
 * (archived `merged:true`). No new round — the AI answers B once.
 */
async function applyMergeReplace(
  context: MakersContext,
  conversationId: string,
  message: string,
): Promise<void> {
  const last = await findLastUserMessage(context, conversationId)
  if (!last) {
    // No row to supersede (shouldn't happen after detection): fall back to a
    // normal persist so the message is never lost.
    await persistUserMessage(context, conversationId, message, [], [])
    return
  }
  await archiveChatlogBestEffort(context, {
    role: 'user',
    content: last.content,
    kind: 'user',
    metadata: { superseded: true },
  })
  const id = last.messageId ?? last.id
  if (id) {
    try {
      await context.store?.deleteMessage({ conversationId, messageId: id })
    } catch {
      /* best-effort: the append below still keeps B */
    }
  }
  // Write B as a clean store row + archive it (merged:true).
  await context.store?.appendMessage({ conversationId, role: 'user', content: message, metadata: {} })
  await archiveChatlogBestEffort(context, {
    role: 'user',
    content: message,
    kind: 'user',
    metadata: { merged: true },
  })
}

/**
 * Case 2 (fragment): B is a short habitual correction fragment. It is archived
 * to the chatlog ONLY (`mergeFragment:true`) — never a store row — so the AI
 * context keeps A alone and answers it once.
 */
async function archiveMergeFragment(
  context: MakersContext,
  conversationId: string,
  message: string,
): Promise<void> {
  await archiveChatlogBestEffort(context, {
    role: 'user',
    content: message,
    kind: 'user',
    metadata: { mergeFragment: true },
  })
}

/**
 * One OpenAI-ready content value for the incoming user turn. Images and files
 * may arrive together: the text part carries the message plus the file
 * reference lines (so the model can still read the stored blobs), followed by
 * one image_url part per image.
 */
function buildUserContent(message: string, images: string[], files: UploadedFile[]): LlmContent {
  const fileLines = files.map((file) => formatFileReference(file))
  const text = message.trim()
    ? fileLines.length > 0
      ? `${message.trim()}\n${fileLines.join('\n')}`
      : message.trim()
    : fileLines.join('\n')
  if (images.length > 0) {
    const parts: LlmContentPart[] = []
    if (text) parts.push({ type: 'text', text })
    for (const url of images) parts.push({ type: 'image_url', image_url: { url } })
    return parts
  }
  if (files.length > 0) return text
  return message
}

/** One model-visible line describing a stored user upload. */
function formatFileReference(file: UploadedFile): string {
  return replacePrompt(prompt('FILE_REFERENCE'), {
    NAME: file.name,
    MIME: file.mime,
    SIZE: String(file.size),
    KEY: file.key,
  })
}

/**
 * Validate and persist a `files` payload into the conversation-scoped blob.
 * Each entry (a data URL string or `{ name?, type?, data }`) is decoded, size
 * checked against `MAX_FILE_BYTES`, capped at `MAX_FILES_PER_REQUEST` per turn,
 * and written to `uploads/<timestamp>-<safeName>` under the conversation scope.
 * Returns the uploaded metadata for the caller to embed in the message.
 *
 * Validation failures throw a clear, user-facing error so no malformed or
 * oversized upload reaches the blob. Stored blob keys are conversation-scoped
 * (never `memory/`, never `_internal/`) — the AI reaches them via the existing
 * `blob_read` / `blob_to_sandbox` tools.
 */
async function validateAndStoreFiles(context: MakersContext, files: ChatFileInput[]): Promise<UploadedFile[]> {
  if (files.length === 0) return []
  if (files.length > MAX_FILES_PER_REQUEST) {
    throw new ValidationError(`一次最多发送 ${MAX_FILES_PER_REQUEST} 个文件（收到 ${files.length} 个）`)
  }
  const conversationId = resolveConversationId(context, SELF_ID)
  const uploaded: UploadedFile[] = []
  for (const input of files) {
    let data: string
    let name: string
    let mimeHint: string
    if (typeof input === 'string') {
      data = input
      name = ''
      mimeHint = ''
    } else {
      data = input.data
      name = typeof input.name === 'string' ? input.name.trim() : ''
      mimeHint = typeof input.type === 'string' ? input.type.trim() : ''
    }
    if (!data || typeof data !== 'string' || !data.trim()) throw new ValidationError('每个文件都必须带 data:<mime>;base64 数据')
    const decoded = decodeDataUrl(data.trim())
    if (decoded === null) {
      throw new ValidationError('文件必须是 data:<mime>;base64 数据（不支持远程 URL）')
    }
    if (decoded.bytes.length > MAX_FILE_BYTES) {
      throw new ValidationError(`单个文件不能超过 4MB`)
    }
    const mime = mimeHint || decoded.mime
    const safeName = sanitizeFileName(name || `${mimeExtension(mime) ?? 'file'}`)
    const key = `${UPLOAD_DIR}/${Date.now()}-${safeName}`
    await writeBlobBytes(context, conversationId, key, decoded.bytes)
    uploaded.push({ key, name: safeName, mime, size: decoded.bytes.length })
  }
  return uploaded
}

/** Strip characters unsafe for a blob-key filename segment. */
function sanitizeFileName(name: string): string {
  const clean = name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80).trim()
  // Defense (L2): require at least one alphanumeric char — a name made only of
  // `.`/`-`/`_` (e.g. "..." or "---") has no real content and falls back.
  if (!/[a-zA-Z0-9]/.test(clean)) return 'file'
  return clean
}

/** A short extension (with dot) for an unrecognized MIME, or null. */
function mimeExtension(mime: string): string | null {
  const map: Record<string, string> = {
    'text/markdown': '.md',
    'text/plain': '.txt',
    'text/csv': '.csv',
    'text/html': '.html',
    'text/xml': '.xml',
    'application/json': '.json',
    'application/pdf': '.pdf',
    'application/zip': '.zip',
    'application/javascript': '.js',
    'application/typescript': '.ts',
  }
  return map[mime.toLowerCase()] ?? null
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export async function onRequest(context: any): Promise<Response> {
  const ctx = asMakersContext(context)
  const denied = requireAuth(ctx)
  if (denied) return denied
  const signal = ctx.request?.signal
  try {
    const message = messageValue(ctx)
    const images = validateImages(imagesValue(ctx))
    const fileInputs = filesValue(ctx)
    if (!message.trim() && images.length === 0 && fileInputs.length === 0) {
      throw new ValidationError('message is required and must not be empty.')
    }
    // Images and files MAY be sent together (the frontend sends every image in
    // both arrays: images[] for the vision model + files[] to persist the blob,
    // and SVG as a file plus a rasterized PNG in images[]). buildUserContent
    // keeps both, and persistUserMessage stores the image-user row with the
    // file metadata, so nothing is dropped or orphaned.
    const conversationId = resolveConversationId(ctx, SELF_ID)
    // DND gate (plan B — ONLY the body `source` field decides): a blocked
    // source (user/heartbeat/timer) is persisted into context but NOT answered
    // now — no LLM call, no stream. alive-timekit-mcp only checks res.ok, so a 200 JSON
    // acknowledgement is the correct swallow-and-confirm shape.
    //
    // The body `source` is trusted directly — the S-1 source-token layer was
    // removed (self-hosted project; ALIVE_AUTH_TOKEN/MCP_AUTH_TOKEN still guard
    // the endpoints). `timer`/`heartbeat` map as-is, everything else is `user`.
    const source = resolveRequestSource(ctx, ctx.request?.body)
    if (await isSourceBlocked(ctx, source)) {
      const blockedFiles = await validateAndStoreFiles(ctx, fileInputs)
      await persistBlockedMessage(ctx, conversationId, message, images, blockedFiles, source)
      return jsonOk({ dnd: 'blocked', source })
    }
    // Heartbeat source: the periodic wake-up now rides the unified /chat
    // endpoint (edgeone.json no longer schedules /heartbeat). It must NOT run
    // the interactive chat path — it becomes a full `runHeartbeat` turn (own
    // wake-trigger text, solitude HEARTBEAT_SYSTEM, auto-compact, diary, state)
    // and returns the same HeartbeatResult envelope as the old /heartbeat.
    // The inbound `message` body (`[system: heartbeat] …`) carries the atm-sent
    // `time:` line. runHeartbeat extracts it (verbatim) and only appends its own
    // `## 现状` section — it does NOT re-generate the time.
    if (source === 'heartbeat') {
      const result = await runHeartbeat(ctx, { signal, message })
      return jsonOk({
        text: result.text,
        turns: result.turns,
        toolCount: result.toolCount,
        touchedSandbox: result.touchedSandbox,
        savedFiles: result.savedFiles,
        now: result.now,
        files: result.files,
        // A retry inside the dedupe window (HEARTBEAT_DEDUPE_MS) ran nothing —
        // surface it so the caller can tell a skipped wake from a real turn.
        ...(result.deduped ? { deduped: true } : {}),
      })
    }
    if (wantsJson(ctx)) {
      const result = await runChat(ctx, { message, images, files: fileInputs, conversationId, signal })
      return jsonOk(result)
    }
    return createSSEResponse(
      (sseSignal) => chatStreamGenerator(ctx, { message, images, files: fileInputs, conversationId, signal: sseSignal }),
      signal,
    )
  } catch (error) {
    return errorResponse(error)
  }
}

/**
 * Persist a DND-blocked incoming message into the store + chatlog so it enters
 * context and is handled with the next user turn. No merge/queue logic runs —
 * a blocked source is never "answered", so it must not be treated as a resend
 * candidate nor start (or interrupt) a turn. The source travels in the chatlog
 * metadata so the next model turn can see where it came from.
 *
 * M-3: the row uses a dedicated `kind: 'dnd-blocked'` (store metadata AND
 * chatlog label) instead of `'user'`, so the merge detector never mistakes a
 * blocked message for a resend candidate. `loadMessages` returns it VERBATIM —
 * no identity prefix (the DND row reads like an ordinary incoming message on
 * the next user turn). The role stays `'user'` so it still enters the model
 * context with the next user turn.
 */
async function persistBlockedMessage(
  context: MakersContext,
  conversationId: string,
  message: string,
  images: string[],
  files: UploadedFile[],
  source: DndSource,
): Promise<void> {
  const content = buildUserContent(message, images, files)
  const storeContent = typeof content === 'string' ? content : JSON.stringify(content)
  const hasImages = images.length > 0
  const hasFiles = files.length > 0
  const metadata: Record<string, unknown> = {
    kind: 'dnd-blocked',
    source,
    dndBlocked: true,
    ...(hasImages ? { hasImage: true } : {}),
  }
  if (hasFiles) {
    metadata.files = files.map((f) => ({ key: f.key, name: f.name, mime: f.mime, size: f.size }))
  }
  await persistHistory(context, conversationId, 'user', storeContent, {
    kind: 'dnd-blocked',
    metadata,
  })
}

function messageValue(context: MakersContext): string {
  const body = context.request?.body
  if (!body || typeof body !== 'object') return ''
  const value = (body as Record<string, unknown>).message
  return typeof value === 'string' ? value : ''
}

function imagesValue(context: MakersContext): string[] {
  const body = context.request?.body
  if (!body || typeof body !== 'object') return []
  const value = (body as Record<string, unknown>).images
  if (!Array.isArray(value)) return []
  return value.filter(isNonEmptyString)
}

function filesValue(context: MakersContext): ChatFileInput[] {
  const body = context.request?.body
  if (!body || typeof body !== 'object') return []
  const value = (body as Record<string, unknown>).files
  if (!Array.isArray(value)) return []
  const files: ChatFileInput[] = []
  for (const item of value) {
    if (typeof item === 'string' && item.trim()) {
      files.push(item.trim())
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const record = item as Record<string, unknown>
      if (typeof record.data === 'string' && record.data.trim()) {
        files.push({
          data: record.data.trim(),
          name: typeof record.name === 'string' ? record.name.trim() : '',
          type: typeof record.type === 'string' ? record.type.trim() : '',
        })
      }
    }
  }
  return files
}

/**
 * Validate the `images` payload before it reaches the store/gateway (P2-2):
 * each entry must be a local `data:image/...;base64,...` URL (remote http/https
 * links are rejected — SSRF / cost transfer), at most MAX_IMAGES_PER_REQUEST,
 * and each decoded to ≤ MAX_IMAGE_BYTES. Throws a clear, user-facing error on
 * any violation. The same check runs in `runChat`, the stream generator and
 * the endpoint so no entry point can bypass it.
 */
function validateImages(images: string[]): string[] {
  const valid: string[] = []
  for (const url of images) {
    if (!IMAGE_DATA_URL_RE.test(url)) {
      throw new ValidationError('图片必须是 data:image/...;base64 数据（不支持远程 URL）')
    }
    const b64 = url.slice(url.indexOf(',') + 1)
    if (base64ByteLength(b64) > MAX_IMAGE_BYTES) {
      throw new ValidationError('单张图片不能超过 4MB')
    }
    valid.push(url)
  }
  if (valid.length > MAX_IMAGES_PER_REQUEST) {
    throw new ValidationError(`一次最多发送 ${MAX_IMAGES_PER_REQUEST} 张图片（收到 ${valid.length} 张）`)
  }
  return valid
}

/** Approximate decoded byte length of a base64 payload (padding-aware). */
function base64ByteLength(b64: string): number {
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding)
}

/**
 * JSON mode opt-out: `?stream=false`/`?stream=0` (query) or
 * `{ "stream": false }` (body) returns the original one-shot JSON envelope.
 * Everything else streams SSE.
 */
function wantsJson(context: MakersContext): boolean {
  const url = context.request?.url ?? ''
  const flag = new URL(url, 'http://local').searchParams.get('stream')
  if (flag === 'false' || flag === '0') return true
  const body = context.request?.body
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    if ((body as Record<string, unknown>).stream === false) return true
  }
  return false
}