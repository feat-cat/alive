/**
 * Shared primitives for the alive project: logger, SSE helpers, platform
 * context types, and the fixed conversation ids used by autonomous turns.
 *
 * Everything here is pure / runtime-agnostic so it can be unit-tested with a
 * mock `context` and does not touch `process.env`.
 */

/**
 * Fixed conversation used by every turn (heartbeat + chat share ONE history —
 * the agent's private thoughts and its conversations with the user live in the
 * same message stream, so they are one continuous self).
 */
export const SELF_ID = 'eo-self'

/** Blob store namespace shared by memory + workspace mirrors. */
export const BLOB_STORE_NAME = 'alive'

/**
 * Platform `store.getMessages` page-size cap. The EdgeOne Makers conversation
 * store documents `limit` as `default 20, range [1, 100]`; a larger value
 * THROWS `MemoryValidationError`. Every `getMessages` call in the codebase
 * must pass a limit inside this range (the old `STORE_MESSAGE_LIMIT = 10_000`
 * made every real store read throw, and `loadMessages` swallowed the throw
 * into `[]` — the freshly persisted user message never reached the model).
 */
export const STORE_READ_LIMIT = 100

/** Default model when AI_GATEWAY_MODEL is not configured. */
export const DEFAULT_MODEL = '@makers/deepseek-v4-flash'

/** Maximum tool turns in a single LLM loop (platform loop-cap rule #10). */
export const DEFAULT_MAX_TURNS = 5

/**
 * Single heartbeat turn budget. Set to 100s (not the 120s task ceiling) so the
 * remaining ~20s is reserved for the final workspace snapshot, state update
 * and response serialization inside the platform timeout.
 */
export const PLAY_TURN_TIMEOUT_MS = 100_000

/** Short LLM call timeout for a single gateway request. */
export const LLM_TIMEOUT_MS = 90_000

/**
 * Silent-output timeout for a single STREAMING LLM request. As long as the
 * gateway keeps emitting content/reasoning deltas the request is never
 * interrupted; only when it stays silent for this long (no new delta at all) is
 * the stream ended — and the text accumulated so far is treated as the model's
 * answer. Non-streaming calls cannot observe per-delta progress, so they keep
 * the longer `LLM_TIMEOUT_MS` total budget instead.
 */
export const LLM_IDLE_TIMEOUT_MS = 30_000

/**
 * Max tool calls executed per round in an LLM loop — prevents a single turn
 * from flooding the context with dozens of results while still allowing a
 * small parallel batch. Single source of truth shared by the JSON loop
 * (`_llm.ts`) and the streaming chat loop (`chat.ts`) so the two paths can
 * never drift (P3-7).
 */
export const MAX_TOOLS_PER_TURN = 4

/**
 * Hard ceiling for the operator-configurable `ALIVE_MAX_TOOLS` value
 * (`resolveMaxTools`). An unbounded value lets a typo (or a very large number)
 * flood the model context with tool results on a single round — the cumulative
 * `TOOL_RESULT_CONTEXT_BUDGET` still bounds the turn, but capping the per-round
 * batch keeps each round's context pressure predictable. 8 is twice the sane
 * default of 4, generous enough for a bigger parallel batch while still small.
 */
export const MAX_TOOLS_PER_TURN_CAP = 8

/** Environment variable that overrides the per-round tool budget (see below). */
export const MAX_TOOLS_ENV = 'ALIVE_MAX_TOOLS'

/**
 * Resolve the per-round tool budget from `ALIVE_MAX_TOOLS` (read via
 * `context.env` — never `process.env`, the project iron rule). Chat and
 * heartbeat share this single setting so both paths behave identically.
 *
 * - positive integer → that value, clamped to `MAX_TOOLS_PER_TURN_CAP` (8);
 * - `0` → **tools disabled**: callers pass `tools: []` so the model is a pure
 *   text responder (no tool definitions reach the gateway);
 * - unset / non-integer / negative → the default `MAX_TOOLS_PER_TURN` (4).
 */
export function resolveMaxTools(context: MakersContext): number {
  const raw = envString(context, MAX_TOOLS_ENV)
  if (!raw) return MAX_TOOLS_PER_TURN
  // A pure unsigned integer only — rejects signs, decimals, whitespace and junk
  // ("3", "007", "12" are valid; "-1", "4.5", "abc", " 3" are not).
  if (!/^\d+$/.test(raw)) return MAX_TOOLS_PER_TURN
  const value = Number(raw)
  if (value === 0) return 0
  return Math.min(value, MAX_TOOLS_PER_TURN_CAP)
}

/**
 * Total budget for tool-result text回填 into the model context across ONE turn
 * (P1-2). A chat turn can run 32 rounds × 4 tools; without a cumulative clamp
 * the context would grow unboundedly (and the request would burn money). 32K
 * chars is generous — a single result already clamps at 4K each — yet bounds a
 * runaway tool session inside the DeepSeek V4 context budget.
 */
export const TOOL_RESULT_CONTEXT_BUDGET = 32_000

/**
 * Environment variable that overrides the whole-turn wall-clock budget for an
 * autonomous/interactive turn (heartbeat + chat + sandbox commands alike).
 * See `resolveTurnTimeoutMs`.
 */
export const TURN_TIMEOUT_ENV = 'ALIVE_TURN_TIMEOUT_MS'

/**
 * Resolve the whole-turn wall-clock budget from `ALIVE_TURN_TIMEOUT_MS` (read
 * via `context.env` — never `process.env`, the project iron rule).
 *
 * - positive unsigned integer → that many milliseconds bound the entire turn
 *   (LLM rounds + tool execution + sandbox commands);
 * - `0` → `undefined` (unlimited): no wall-clock abort is armed; the turn is
 *   bounded only by the tool-count budget (`ALIVE_MAX_TOOLS`) and the platform's
 *   own ~30-minute ceiling;
 * - unset / empty / whitespace / non-integer / negative → the default
 *   `PLAY_TURN_TIMEOUT_MS` (100s), so an unconfigured deployment still bounds a
 *   heartbeat/chat turn and reserves ~20s for the final snapshot inside the
 *   platform timeout. Only an explicit `0` opts out of the wall clock.
 *
 * Returns `undefined` for unlimited, or the ms budget for a bounded turn.
 */
export function resolveTurnTimeoutMs(context: MakersContext): number | undefined {
  const raw = envString(context, TURN_TIMEOUT_ENV)
  if (!raw) return PLAY_TURN_TIMEOUT_MS
  // A pure unsigned integer only — rejects signs, decimals, whitespace and junk
  // ("3", "007", "120000" are valid; "-1", "4.5", "abc", " 3", "" are not).
  if (!/^\d+$/.test(raw)) return PLAY_TURN_TIMEOUT_MS
  const value = Number(raw)
  if (value === 0) return undefined
  return value
}

/**
 * User-facing message when an interactive chat turn exceeds its wall-clock
 * budget (`ALIVE_TURN_TIMEOUT_MS`, resolved by `resolveTurnTimeoutMs` — never
 * a hard-coded chat constant). Thrown as an AbortError so `errorResponse`
 * (JSON) and the SSE transport treat it as an abort while still surfacing this
 * descriptive text (P2-3).
 */
export const CHAT_TIMEOUT_MESSAGE = '这条请求跑太久了，请重新发一次。'

/**
 * Max decoded size per image sent to the gateway (4MB — a base64 string of
 * ~5.6M chars). Shared by chat's user-image validation and the media read
 * paths (blob_read / workspace_read `asMedia`) so every image carrier obeys
 * the same limit.
 */
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024

export interface Env {
  AI_GATEWAY_API_KEY?: string
  AI_GATEWAY_BASE_URL?: string
  AI_GATEWAY_MODEL?: string
  [key: string]: string | undefined
}

/**
 * Persistent KV that MAY be conversation-scoped. The real platform either
 * scopes `store.state` to the current conversation implicitly or keys it by a
 * global string; callers pass the explicit `conversationId` anyway so the two
 * behaviours are indistinguishable. `_state.ts` additionally splits SELF vs
 * PLAY into distinct keys (`agent_state_self` / `agent_state_play`) so the two
 * autonomous personas never overwrite each other under either platform model.
 */
export interface StoreState {
  get<T>(key: string, conversationId?: string): Promise<T | null>
  set(key: string, value: unknown, conversationId?: string): Promise<void>
  delete(key: string, conversationId?: string): Promise<void>
}

/**
 * A blob file the agent chose to deliver to the user via `send_file_to_user`.
 * Carried back from the tool run to the /chat response, where it becomes a
 * `file` SSE event (streaming) or a `files` JSON field (heartbeat / ?stream=false)
 * with a `/file?key=…` download URL the frontend can use.
 */
export interface DeliverFile {
  /** Conversation-scoped relative blob key (e.g. `uploads/…` / `screenshots/…`). */
  key: string
  /** User-facing filename (usually the key's basename, sanitized). */
  name: string
  /** MIME type (from the blob key's extension when no stored contentType). */
  mime: string
  /** Decoded byte size. */
  size: number
  /**
   * Optional one-line note the agent wrote for the user (the `description`
   * argument of `send_file_to_user`). Surfaced verbatim in the /chat file event
   * and the `files` JSON field so the frontend can show why the file was sent.
   */
  description?: string
}

export interface StoreMessage {
  /** Platform message id (`msg_xxx`); present on rows read back from the real store. */
  messageId?: string
  /** Back-compat id field used by the in-memory test store (`'1'`, `'2'`, …). */
  id?: string
  role: string
  content: string
  metadata?: Record<string, unknown>
  createdAt?: string
}

export interface StoreLike {
  state: StoreState
  appendMessage(opts: {
    conversationId: string
    role: string
    content: string
    metadata?: Record<string, unknown>
  }): Promise<unknown>
  getMessages(opts: {
    conversationId: string
    limit?: number
    order?: 'asc' | 'desc'
    /** Cursor: fetch messages after this messageId (pagination, platform API). */
    after?: string
    /** Cursor: fetch messages before this messageId (pagination, platform API). */
    before?: string
  }): Promise<StoreMessage[]>
  deleteMessage(opts: {
    conversationId: string
    messageId: string
  }): Promise<unknown>
  getConversation(opts: {
    conversationId: string
  }): Promise<{ messageCount?: number; metadata?: Record<string, unknown> } | null>
  updateConversation(id: string, opts: { metadata: Record<string, unknown> }): Promise<unknown>
}

export interface SandboxCommandResult {
  stdout: unknown
  stderr: unknown
  exitCode: number
}

/**
 * The EdgeOne Makers platform's native browser automation surface
 * (`context.sandbox.browser`). Based on a real Chromium + Playwright/CDP; the
 * flat tool names the LLM sees (`browser_fetch` / `browser_screenshot` /
 * `browser_click` / `browser_type` / `browser_evaluate`) each delegate to the
 * corresponding atomic method on this object. Optional because the sandbox may
 * not expose a browser in every runtime; the browser tools must then degrade to
 * a clear "沙箱浏览器不可用" error rather than crash.
 */
export interface BrowserLike {
  /** Navigate to a URL in a real browser; returns rendered page metadata + HTML. */
  goto(url: string): Promise<unknown>
  /** Screenshot the current page (or `url`), returning `{ base64Image }` when available. */
  screenshot(url?: string, fullPage?: boolean): Promise<unknown>
  /** Click an element by CSS selector on the current page. */
  click(selector: string): Promise<unknown>
  /** Type `text` into an element matched by `selector`. */
  type(selector: string, text: string): Promise<unknown>
  /** Run `script` in the page context; returns its result. */
  evaluate(script: string): Promise<unknown>
}

export interface SandboxLike {
  commands: {
    run(cmd: string, opts?: { cwd?: string; timeout?: number; signal?: AbortSignal }): Promise<SandboxCommandResult>
  }
  files: {
    read(path: string): Promise<unknown>
    write(path: string, content: string): Promise<unknown>
    list(path: string): Promise<unknown>
    makeDir(path: string): Promise<unknown>
    exists(path: string): Promise<boolean>
    remove(path: string): Promise<unknown>
  }
  /** Optional native browser automation surface (real Chromium + Playwright). */
  browser?: BrowserLike
}

export interface MakersContext {
  env: Env
  conversation_id?: string
  request?: {
    body?: unknown
    headers?: Record<string, string | string[] | undefined>
    signal?: AbortSignal
    url?: string
  }
  store?: StoreLike
  sandbox?: SandboxLike
  utils?: {
    abortActiveRun?: (conversationId: string) => Promise<{ aborted?: boolean } | undefined>
  }
  [key: string]: unknown
}

/** Platform entry passes an opaque `any`; narrow it once at the boundary. */
export function asMakersContext(value: unknown): MakersContext {
  return value as MakersContext
}

/**
 * Read a string env var from the platform-injected context (never process.env).
 * Returns `''` when unset / non-string / whitespace-only.
 */
export function envString(context: MakersContext, key: string): string {
  const value = context.env?.[key]
  return typeof value === 'string' ? value.trim() : ''
}

export function createLogger(name: string): {
  log: (...args: unknown[]) => void
  error: (...args: unknown[]) => void
} {
  return {
    log: (...args: unknown[]) => console.log(`[${name}][${new Date().toISOString()}]`, ...args),
    error: (...args: unknown[]) => console.error(`[${name}][${new Date().toISOString()}]`, ...args),
  }
}

/** SSE event envelope (platform recommended convention). */
export function sseEvent(data: Record<string, unknown>): string {
  return `data: ${JSON.stringify(data)}\n\n`
}

/** Standard SSE end-of-stream sentinel: `data: [DONE]\n\n`. */
export function sseDone(): string {
  return 'data: [DONE]\n\n'
}

/**
 * Wrap an async generator of SSE frames into a `text/event-stream` Response.
 * A 5s `ping` frame keeps proxies from closing idle streams; generator errors
 * become an `error_message` frame (AbortError / aborted signals are silent).
 * A client disconnect (`cancel()`) sets an internal flag that stops the
 * generator loop, and every `controller.enqueue` in the error path is wrapped
 * in try/catch — an enqueue on an already-cancelled controller throws and must
 * never escape the stream. CORS is applied like `jsonOk`/`jsonError` so a web
 * frontend can consume the stream cross-origin.
 */
export function createSSEResponse(
  generator: (signal?: AbortSignal) => AsyncGenerator<string>,
  signal?: AbortSignal,
): Response {
  const encoder = new TextEncoder()
  let cancelled = false
  const readableStream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const heartbeat = setInterval(() => {
        if (cancelled) return
        try {
          controller.enqueue(encoder.encode(sseEvent({ type: 'ping', ts: Date.now() })))
        } catch {
          /* stream closed */
        }
      }, 5_000)
      try {
        for await (const chunk of generator(signal)) {
          if (signal?.aborted || cancelled) break
          controller.enqueue(encoder.encode(chunk))
        }
      } catch (error) {
        const err = error as Error
        // Client disconnects (signal aborted / cancelled) and generic aborts are
        // silent, but a descriptive server-side abort (e.g. the chat wall-clock
        // timeout carrying `CHAT_TIMEOUT_MESSAGE`) still surfaces an
        // `error_message` frame so the user sees why the stream ended (P2-3).
        if (!signal?.aborted && !cancelled) {
          const isGenericAbort =
            err instanceof Error &&
            err.name === 'AbortError' &&
            (err.message === 'Aborted' ||
              err.message === 'LLM request aborted' ||
              err.message === 'Request aborted' ||
              !err.message)
          if (!isGenericAbort) {
            try {
              controller.enqueue(encoder.encode(sseEvent({ type: 'error_message', content: err.message })))
            } catch {
              /* client disconnected while the error frame was enqueued */
            }
          }
        }
      } finally {
        clearInterval(heartbeat)
        try {
          controller.close()
        } catch {
          /* already closed */
        }
      }
    },
    cancel() {
      cancelled = true
    },
  })
  return new Response(readableStream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...CORS_HEADERS,
    },
  })
}

/** Replace any character not safe for a blob-key/workspace segment. */
export function safeSegment(value: string): string {
  const clean = value.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80)
  return clean.length > 0 ? clean : 'default'
}

export function nowIso(): string {
  return new Date().toISOString()
}

/** Conversation id for a request: header/body/conversation_id, else a fallback. */
export function resolveConversationId(context: MakersContext, fallback: string): string {
  const header = readHeader(context, 'makers-conversation-id')
  const bodyConv = bodyValue(context, 'conversation_id')
  const direct = context.conversation_id
  const candidate = header || bodyConv || direct
  return candidate && candidate.trim() ? candidate.trim() : fallback
}

export function readHeader(context: MakersContext, name: string): string {
  const value = context.request?.headers?.[name]
  if (Array.isArray(value)) return String(value[0] ?? '')
  return typeof value === 'string' ? value : ''
}

export function bodyValue(context: MakersContext, key: string): string {
  const body = context.request?.body
  if (!body || typeof body !== 'object') return ''
  const value = (body as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : ''
}

/**
 * Optional bearer-token auth. Reads `ALIVE_AUTH_TOKEN` from the platform
 * context (never `process.env`); trimmed, `''` when unset or whitespace-only.
 */
export function authToken(context: MakersContext): string {
  return envString(context, 'ALIVE_AUTH_TOKEN')
}

/**
 * Enforce optional auth on a request. When `ALIVE_AUTH_TOKEN` is unset (or
 * empty) the endpoint stays open (local dev) and this returns `null`. When set,
 * the request must carry `Authorization: Bearer <token>` with the exact token
 * value (case-sensitive comparison); otherwise a 401 JSON response is returned.
 */
export function requireAuth(context: MakersContext): Response | null {
  const token = authToken(context)
  if (!token) return null
  // Headers reach us as a plain object; the runtime may deliver the key in
  // either casing, so accept both. `readHeader` handles array values too.
  const header = readHeader(context, 'authorization') || readHeader(context, 'Authorization')
  // KNOWN LIMITATION: this is not a timing-safe comparison. For the single
  // tenant / self-use / free-tier threat model this is acceptable. If it ever
  // needs hardening, hash the token (e.g. SHA-256) and the candidate before a
  // constant-time compare (`crypto.timingSafeEqual`). No logic change here.
  if (header === `Bearer ${token}`) return null
  return jsonError(401, 'Unauthorized')
}

/**
 * Common CORS headers on every JSON response so the web frontend can call the
 * endpoints cross-origin. The object is shared (const, never mutated) — jsonOk
 * and jsonError both spread it into a fresh headers map per response.
 */
const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-allow-headers': 'content-type,authorization',
} as const

export function jsonError(status: number, message: string, extra?: Record<string, unknown>): Response {
  return Response.json({ ok: false, error: message, ...extra }, {
    status,
    headers: { 'cache-control': 'no-store', ...CORS_HEADERS },
  })
}

export function jsonOk(payload: Record<string, unknown>): Response {
  return Response.json({ ok: true, ...payload }, {
    headers: { 'cache-control': 'no-store', ...CORS_HEADERS },
  })
}

/**
 * A user-facing input validation failure (empty message, unsupported/oversized
 * upload, too many attachments, …). `errorResponse` maps it to HTTP 400 so a
 * client can tell "the request itself was wrong" from an internal 500.
 */
export class ValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ValidationError'
  }
}

/** Map any thrown error to a stable JSON error response (rule #11: never crash). */
export function errorResponse(error: unknown): Response {
  const message = error instanceof Error ? error.message : String(error)
  const aborted = error instanceof Error && (error.name === 'AbortError' || /aborted/i.test(message))
  if (aborted) {
    // A descriptive abort message (e.g. the chat wall-clock timeout carrying
    // `CHAT_TIMEOUT_MESSAGE`) keeps its text; the generic abort signals fall
    // back to the standard "Request aborted".
    const generic =
      message === 'Request aborted' ||
      message === 'Aborted' ||
      message === 'LLM request aborted' ||
      /aborted/i.test(message)
    return jsonError(499, generic ? 'Request aborted' : message)
  }
  // Input validation failures are the caller's fault: 400, not 500.
  if (error instanceof ValidationError) return jsonError(400, message)
  return jsonError(500, message)
}

/** Keep the first N bytes of a string (model context budget). */
export function clampText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}…[truncated]`
}

/**
 * Levenshtein edit distance between two strings (number of single-character
 * insertions/deletions/substitutions to turn `a` into `b`). Pure, DP-based,
 * O(min(a,b)) memory via two rolling rows. Used by chat's user-message merge
 * detection (a typo-fixed resend differs by a tiny distance).
 */
export function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  if (a.length === 0) return b.length
  if (b.length === 0) return a.length
  // Keep the shorter string as the column dimension for O(min) memory.
  const left = a.length <= b.length ? a : b
  const right = a.length <= b.length ? b : a
  let prev = new Array<number>(right.length + 1)
  let curr = new Array<number>(right.length + 1)
  for (let j = 0; j <= right.length; j += 1) prev[j] = j
  for (let i = 1; i <= left.length; i += 1) {
    curr[0] = i
    const leftChar = left[i - 1]
    for (let j = 1; j <= right.length; j += 1) {
      const cost = leftChar === right[j - 1] ? 0 : 1
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
    }
    const swap = prev
    prev = curr
    curr = swap
  }
  return prev[right.length]
}
