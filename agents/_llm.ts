/**
 * LLM access through the Makers AI Gateway. Reads AI_GATEWAY_* from
 * `context.env` (never process.env), calls `${AI_GATEWAY_BASE_URL}/chat/completions`,
 * and drives a bounded tool-calling loop (rule #10: cap your loops).
 *
 * Requests include an `x-gateway-quota-bypass: true` header — inherited from
 * the deepseek-harness template for the EdgeOne Makers AI Gateway to recognize
 * (it may lift free-tier quota accounting for this agent). Whether the gateway
 * actually needs it is UNVERIFIED: if deployment shows the header is
 * unnecessary or rejected, delete the line from the fetch headers below. See
 * README "已知限制" for the pending deployment confirmation.
 */
import {
  DEFAULT_MAX_TURNS,
  DEFAULT_MODEL,
  envString,
  LLM_IDLE_TIMEOUT_MS,
  LLM_TIMEOUT_MS,
  resolveMaxTools,
  TOOL_RESULT_CONTEXT_BUDGET,
  type DeliverFile,
  type MakersContext,
} from './_shared.ts'
import { prompt } from './_prompts.ts'

export interface LlmToolCall {
  id: string
  name: string
  /** Model-provided args: usually a JSON string, but some gateways send an object. */
  arguments: string | Record<string, unknown>
}

export interface LlmToolDef {
  name: string
  description: string
  parameters: Record<string, unknown>
}

/** OpenAI-style text part of a multimodal content array. */
export interface LlmTextPart {
  type: 'text'
  text: string
}

/** OpenAI-style image part; `url` is a base64 `data:` URL or an http(s) URL. */
export interface LlmImagePart {
  type: 'image_url'
  image_url: { url: string }
}

export type LlmContentPart = LlmTextPart | LlmImagePart

/**
 * Message content for the AI Gateway: either plain text (the common case —
 * heartbeat, compact, tool results, most chat turns) or an OpenAI multimodal
 * content array (text + `image_url` parts, used by chat when the user sends
 * images). The normalizer below never flattens/splices the array — it passes
 * the value through verbatim so the structured parts survive serialization.
 */
export type LlmContent = string | LlmContentPart[]

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: LlmContent
  tool_calls?: LlmToolCall[]
  tool_call_id?: string
  name?: string
}

/**
 * OpenAI-standard tool_call entry as the DeepSeek V4 gateway's strict serde
 * requires: each item carries `type: 'function'` and nests the flat
 * `{ id, name, arguments }` inside `function: { name, arguments }`. Sending
 * the flat shape 400s live with `messages[i]: missing field name`.
 */
export interface ProviderToolCall {
  id: string
  type: 'function'
  function: {
    name: string
    arguments: string
  }
}

/** Upstream wire message: name-normalized + tool_calls wrapped. */
export interface ProviderMessage {
  role: LlmMessage['role']
  content: LlmContent
  tool_calls?: ProviderToolCall[]
  tool_call_id?: string
  name?: string
}

/**
 * The DeepSeek V4 gateway (via EdgeOne Makers `@makers/deepseek-v4-flash`)
 * deserializes every request message with a Rust serde target type that
 * REQUIRES a `name` field on non-system messages (observed live: 400
 * `messages[1]: missing field name` on the first heartbeat trigger) and an
 * OpenAI-standard `tool_calls` array (flat `{ id, name, arguments }` items
 * 400 with `missing field name` too). Standard OpenAI clients only send
 * `{ role, content }`, which the strict schema rejects. This normalizer
 * guarantees every outbound message is complete: non-system messages get a
 * participant `name` (role-derived), assistant `tool_calls` are wrapped into
 * `{ id, type: 'function', function: { name, arguments } }`, and system
 * messages / messages that already carry a name (runtime `tool` results use
 * the function name) pass through their fields unchanged.
 */
export function withProviderMessageName(messages: LlmMessage[]): ProviderMessage[] {
  return messages.map(normalizeOutboundMessage)
}

/**
 * Wrap a flat `LlmToolCall` into the OpenAI-standard tool_call entry. `arguments`
 * is already a JSON string for most gateways; an object is stringified here.
 */
export function toStandardToolCalls(toolCalls: LlmToolCall[] | undefined): ProviderToolCall[] {
  if (!toolCalls || toolCalls.length === 0) return []
  return toolCalls.map((call) => ({
    id: call.id,
    type: 'function' as const,
    function: {
      name: call.name,
      arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments),
    },
  }))
}

/**
 * Normalize one outbound message for the strict gateway: add a role-derived
 * `name` to non-system messages that lack one, and wrap assistant `tool_calls`
 * into the OpenAI standard shape. The field is omitted entirely when the
 * message has no tool calls.
 */
export function normalizeOutboundMessage(message: LlmMessage): ProviderMessage {
  const hasName = typeof message.name === 'string' && message.name.trim().length > 0
  const name = hasName ? message.name : message.role === 'system' ? undefined : message.role
  const out: ProviderMessage = { role: message.role, content: message.content }
  if (name !== undefined) out.name = name
  if (message.tool_call_id !== undefined) out.tool_call_id = message.tool_call_id
  const toolCalls = toStandardToolCalls(message.tool_calls)
  if (toolCalls.length > 0) out.tool_calls = toolCalls
  return out
}

/* ------------------------------------------------------------------ */
/* Vision degradation (multimodal → text fallback)                     */
/* ------------------------------------------------------------------ */

/**
 * System-note appended when the gateway rejects image input so the model knows
 * the user tried to send a picture and must reply in text.
 */
export const VISION_UNSUPPORTED_NOTE = prompt('VISION_UNSUPPORTED_NOTE')

/**
 * Gateway 400s that mean "this model cannot see" — matched on vision-specific
 * tokens with word boundaries. The broad old pattern (`image|not support`)
 * also matched unrelated gateway errors such as "temperature not supported"
 * and triggered a pointless vision-degraded retry.
 *
 * In addition to the explicit vision tokens (`image_url` / `data:image` /
 * `vision` / `multimodal`), the gateway ALSO 400s with an `image decode error`
 * when it receives an `image_url` part it cannot decode (e.g. a format its
 * vision pipeline rejects). The gateway's decode error does NOT echo the
 * `data:image` URL — it only says `image decode error: image: unknown format`
 * — so the bare vision-token list would miss it and the strip-images retry
 * would never fire. The `image decode` branch below catches exactly that
 * decode-failure wording without re-opening the broad `image` match (which
 * wrongly hit unrelated "temperature not supported"-style 400s).
 */
const VISION_UNSUPPORTED_RE = /\b(image_url|data:image|vision|multimodal|multi[- ]?modal|image decode)\b/i

/** The gateway error message must literally carry the 400 HTTP status. */
const VISION_UNSUPPORTED_STATUS_RE = /\bAI gateway HTTP 400\b/

/**
 * True when an AI Gateway error indicates image/multimodal input is not
 * supported by the current model. The message must carry a vision-specific
 * token (image_url / data:image / vision / multimodal / multi-modal) AND the
 * gateway HTTP status must be 400 — an unrelated "temperature not supported"
 * 400 or a plain 503 must never trigger the vision degradation retry. Used by
 * the chat endpoint to retry the turn WITHOUT images on a fresh request.
 */
export function isVisionUnsupportedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return VISION_UNSUPPORTED_STATUS_RE.test(message) && VISION_UNSUPPORTED_RE.test(message)
}

/**
 * Collapse multimodal content back to text: returns the concatenation of the
 * `text` parts (trimmed), or `fallback` when the content had no usable text.
 * String content is returned untouched, so this is safe to call on ANY message
 * (system/assistant/history that never carried images pass through).
 */
export function stripImageContent(content: LlmContent, fallback = '（图片已省略，当前模型不支持视觉输入）'): string {
  if (typeof content === 'string') return content
  const text = content
    .filter((part): part is LlmTextPart => part.type === 'text')
    .map((part) => part.text.trim())
    .filter(Boolean)
    .join('\n')
    .trim()
  return text.length > 0 ? text : fallback
}

/**
 * Build the degraded request for vision-less models: the first system message
 * gains `VISION_UNSUPPORTED_NOTE`, and every other message has its image parts
 * stripped (`stripImageContent`) so the gateway never sees a bare `image_url`
 * part again. Used once after a vision-unsupported 400.
 */
export function degradeVisionMessages(messages: LlmMessage[]): LlmMessage[] {
  return messages.map((message, index) => {
    if (index === 0 && message.role === 'system') {
      const base = typeof message.content === 'string' ? message.content : ''
      const note = base.length > 0 ? `${base}\n\n${VISION_UNSUPPORTED_NOTE}` : VISION_UNSUPPORTED_NOTE
      return { ...message, content: note }
    }
    return { ...message, content: stripImageContent(message.content) }
  })
}

export interface ToolRunRecord {
  name: string
  args: Record<string, unknown>
  isError: boolean
  content: string
}

export interface ToolRunner {
  (
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{
    content: string
    isError?: boolean
    declined?: boolean
    declineReason?: string
    /** Optional multimodal image parts (blob_read/workspace_read `asMedia`). */
    media?: LlmImagePart[]
    /** Optional "deliver this blob file to the user" intent (send_file_to_user). */
    deliverFile?: DeliverFile
  }>
}

/**
 * Compose the `role:'tool'` message content from a tool result: a plain string
 * when no media (or the result errored), otherwise a multimodal content array
 * with any text first, then the `image_url` parts. The gateway retries a
 * vision-unsupported 400 through the existing degradation path. Pass
 * `keepMedia = false` on a vision-degraded retry so the tool media never
 * reaches the gateway again (an empty-text result gets a placeholder).
 */
export function toolResultContent(
  result: { content: string; isError?: boolean; media?: LlmImagePart[] },
  keepMedia = true,
): LlmContent {
  const media = result.media
  if (result.isError === true || !media || media.length === 0) return result.content
  if (!keepMedia) {
    const text = result.content.trim()
    return text ? text : '（图片已省略，当前模型不支持视觉输入）'
  }
  const parts: LlmContentPart[] = []
  if (result.content.trim()) parts.push({ type: 'text', text: result.content })
  parts.push(...media)
  return parts
}

export interface ChatOptions {
  context: MakersContext
  conversationId: string
  messages: LlmMessage[]
  tools?: LlmToolDef[]
  toolRunner?: ToolRunner
  maxTurns?: number
  signal?: AbortSignal
  temperature?: number
  maxTokens?: number
  /**
   * When true, the returned text mirrors the streaming chat loop: every round's
   * non-empty content is preserved (intermediate half-sentences survive tool
   * rounds), and a budget-exhausted tool-only turn falls back to
   * `TOOL_ONLY_REPLY_NOTE` instead of an empty reply. Defaults to false so
   * heartbeat/compact (which only need the final text) keep their exact output.
   */
  accumulateText?: boolean
  /**
   * Called immediately before EVERY LLM request in the turn loop (including the
   * first). Returns additional messages to append to the working array — used by
   * chat/heartbeat to fold interrupt-queue user messages into the running turn.
   * Returns [] when there is nothing to drain.
   */
  drainMessages?: (messages: LlmMessage[]) => Promise<LlmMessage[]>
  /**
   * Vision-degraded retry: set true when the caller is re-running a turn WITHOUT
   * images after the gateway rejected a previous multimodal request. Tool results
   * are then composed with media stripped (`toolResultContent(result, false)`)
   * so a `blob_read asMedia` image never reaches the gateway a second time.
   */
  stripToolMedia?: boolean
}

/**
 * One round of a chat-completion loop, used by the non-streaming chat path to
 * archive the TRUE timeline: each round's own thinking + the tools it ran, tagged
 * with its 1-based `turn`. Reasoning is split per round — never concatenated —
 * so `/history` and the frontend can interleave 思考 → 工具 → 思考 → 工具 → 回答.
 */
export interface ChatTurnArchive {
  /** 1-based round index within this chat request. */
  turn: number
  /** The full text spoken in this round ('' for a prose-less tool round). */
  text: string
  /** DeepSeek thinking emitted in this round (absent when none). */
  reasoning?: string
  /** Tool results executed in this round (empty when none). */
  toolResults: ToolRunRecord[]
}

export interface ChatResult {
  text: string
  turns: number
  toolResults: ToolRunRecord[]
  /**
   * Concatenated `reasoning_content` (DeepSeek thinking) across every round.
   * Optional: absent when the gateway returned no reasoning. heartbeat/compact
   * ignore it; chat persists the per-round thinking into the JSON chatlog archive.
   */
  reasoning?: string
  /**
   * Per-round archive records in execution order. The last entry is the final
   * answer round; chat uses this to persist thinking per turn (chatlog-only)
   * plus tool records tagged with their round.
   */
  turnRecords: ChatTurnArchive[]
  /**
   * True when the turn ended because the model called `decline_response`:
   * no assistant text was produced, `text` is `''`, and `declinedContent` holds
   * the context row to persist (e.g. `（选择不回应：原因）`). The caller decides
   * how to archive it (store row + chatlog) — `_llm` itself never touches the store.
   */
  declined?: boolean
  /** Content for the persisted `kind:'declined'` history row (set when declined). */
  declinedContent?: string
  /**
   * Blob files the agent chose to deliver to the user this turn (via
   * `send_file_to_user`), in call order. The caller turns these into a `files`
   * JSON field (heartbeat / ?stream=false) or a `file` SSE event (streaming),
   * each carrying the `/file?key=…` download URL.
   */
  files?: DeliverFile[]
}

/** Neutral reply for a tool-only turn whose context budget forces an early close (same wording as the streaming chat path). */
export const TOOL_ONLY_REPLY_NOTE = prompt('TOOL_ONLY_REPLY_NOTE')

/**
 * Note appended when a round's tool_calls exceed `MAX_TOOLS_PER_TURN`: the
 * model must know its 5th+ calls were NOT executed so it can retry on the next
 * round (P2-5). Sent as a system message (not role:'tool') so the strict
 * gateway serde never sees a tool_call_id with no matching assistant tool_calls
 * entry — a fabricated `tool_call_id:'truncated'` would risk a 400.
 */
export function truncatedToolsNote(maxPerTurn: number, requested: number): LlmMessage {
  return {
    role: 'system',
    content:
      `[本轮工具数达到上限 ${maxPerTurn}，实际收到 ${requested} 个调用，` +
      `第 ${maxPerTurn + 1} 个及之后的调用未执行。如还需要这些操作，请在下一轮继续。]`,
  }
}

export interface GatewayEnv {
  apiKey: string
  baseUrl: string
  model: string
  /**
   * Optional `reasoning_effort` derived from a `:none|:low|:medium|:high|:max`
   * suffix on `AI_GATEWAY_MODEL`. Absent when no suffix was configured, so the
   * gateway keeps its default (thinking on).
   */
  reasoningEffort?: ReasoningEffort
  /**
   * Optional context-window (token) derived from a `[1m]`-style bracket on
   * `AI_GATEWAY_MODEL` (e.g. `[1m]`, `[256k]`, `[256000]`). Absent when no
   * bracket was configured — callers (auto-compact) then fall back to their own
   * default (256k). The bracket is only a compact-trigger hint and is NEVER
   * sent to the gateway as part of `model`.
   */
  contextWindow?: number
}

/** Accepted `AI_GATEWAY_MODEL` suffixes → `reasoning_effort` values. */
const REASONING_EFFORT_SUFFIXES = ['none', 'low', 'medium', 'high', 'max'] as const
export type ReasoningEffort = (typeof REASONING_EFFORT_SUFFIXES)[number]

export interface ParsedModel {
  modelName: string
  reasoningEffort?: ReasoningEffort
  contextWindow?: number
}

/** Bracket match inside a model name: `[digits]` with an optional k/m unit. */
const CONTEXT_WINDOW_RE = /\[(\d+)(?:[kKmM])?\]/

/**
 * Parse a context-window bracket marker (`[1m]` / `[256k]` / `[1000000]` /
 * `[256000]`, case-insensitive k/m unit) into a token count. Returns the number
 * of tokens (pure digits → as-is; `k` → ×1000; `m` → ×1_000_000), or undefined
 * when the input is not a valid bracket (empty, negative, missing brackets, an
 * unknown unit…).
 */
export function parseContextWindow(raw: string): number | undefined {
  const match = /^\[(\d+)([kKmM])?\]$/.exec(raw.trim())
  if (!match) return undefined
  const value = Number(match[1])
  const unit = match[2]
  const multiplier = unit === 'k' || unit === 'K' ? 1000 : unit === 'm' || unit === 'M' ? 1_000_000 : 1
  return value * multiplier
}

/**
 * Parse an `AI_GATEWAY_MODEL` value into its wire model name plus optional
 * `reasoning_effort` (from a `:none|:low|:medium|:high|:max` suffix) and
 * optional `contextWindow` (from a `[1m]`-style bracket). Both markers may
 * appear in ANY order/combination (`[1m]:low`, `:low[1m]`, `[256k]`, `:max`).
 * They are always stripped from the returned `modelName` — neither is ever
 * sent to the gateway as part of `model`. Unknown `:suffix` values are ignored
 * (the name stays untouched, no effort) so an arbitrary model id can never be
 * mangled by a typo.
 */
export function parseGatewayModel(raw: string): ParsedModel {
  const out: ParsedModel = { modelName: '' }
  let model = raw.trim()
  let hadWindow = false
  // 1. Strip the `[1m]`-style context-window bracket from anywhere.
  const windowMatch = CONTEXT_WINDOW_RE.exec(model)
  if (windowMatch) {
    const window = parseContextWindow(windowMatch[0])
    if (window !== undefined) out.contextWindow = window
    hadWindow = true
    model = model.slice(0, windowMatch.index) + model.slice(windowMatch.index + windowMatch[0].length)
  }
  // 2. Strip a trailing known reasoning-effort suffix. A leading `:` is only
  //    treated as a suffix when a window bracket was present too (so a bare
  //    `:none` keeps its model name, but `:low[1m]` strips both).
  const idx = model.lastIndexOf(':')
  if (idx > 0 || (idx === 0 && hadWindow)) {
    const suffix = model.slice(idx + 1)
    if ((REASONING_EFFORT_SUFFIXES as readonly string[]).includes(suffix)) {
      out.reasoningEffort = suffix as ReasoningEffort
      model = model.slice(0, idx)
    }
  }
  out.modelName = model
  return out
}

/**
 * Environment variable name carrying the optional "request parameter passthrough"
 * JSON object. See `parseLlmExtraEnv` for how it is merged into every LLM request.
 */
export const LLM_EXTRA_ENV = 'ALIVE_LLM_EXTRA'

/**
 * Parse `ALIVE_LLM_EXTRA` (read only from `context.env`, never process.env) into
 * a plain object that overrides the fixed default LLM request parameters.
 *
 * The value is a RAW JSON object string — alive does NOT validate or interpret
 * its contents beyond a whitelist, it passes only the object's top-level
 * properties that are on `LLM_EXTRA_ALLOWED_KEYS` (sampling parameters like
 * `temperature` / `max_tokens` / `reasoning_effort`) through into the
 * AI-gateway request body (merged LAST so they win over every hard-coded
 * default). Keys outside that whitelist — structural fields such as `model`,
 * `stream`, `messages`, `tools` — are ignored and never merged.
 *
 * Failure handling: an unset var, a non-string value, or invalid JSON all
 * degrade silently to `{}` (the request keeps its defaults) — a malformed
 * config must never crash or fail an LLM request.
 */
export function parseLlmExtraEnv(context: MakersContext): Record<string, unknown> {
  const raw = envString(context, LLM_EXTRA_ENV)
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    // Invalid JSON → ignore silently; the fixed defaults stand.
    return {}
  }
}

/**
 * Keys from `ALIVE_LLM_EXTRA` (see `parseLlmExtraEnv`) that are allowed to
 * override the fixed request body. Only request-parameter (sampling) knobs are
 * on the list — structural fields like `model` / `stream` / `messages` / `tools`
 * are deliberately NOT, so an operator config can never corrupt the request
 * shape or bypass the code's tool handling. Anything outside this set is
 * ignored (never merged).
 */
export const LLM_EXTRA_ALLOWED_KEYS: readonly string[] = [
  'temperature',
  'max_tokens',
  'top_p',
  'reasoning_effort',
  'thinking',
  'seed',
  'presence_penalty',
  'frequency_penalty',
]

/**
 * Build the OpenAI-compatible request body shared by the blocking
 * (`stream: false`) and streaming (`stream: true`) completion calls.
 * DeepSeek V4's strict serde requires the `name` fields on non-system
 * messages and the OpenAI-standard tool wrappers, so outbound messages are
 * normalized here exactly like `singleCall` did before the extraction.
 *
 * `extraBody` (from `ALIVE_LLM_EXTRA`, see `parseLlmExtraEnv`) is spread LAST
 * so its keys override every default already placed on the body — it is the
 * highest-priority layer for request-parameter passthrough. It is filtered to
 * `LLM_EXTRA_ALLOWED_KEYS` first so only sampling parameters can override the
 * body; structural fields can never be clobbered.
 */
export function buildChatBody(
  gateway: GatewayEnv,
  messages: LlmMessage[],
  tools: LlmToolDef[] | undefined,
  temperature: number,
  maxTokens: number | undefined,
  stream: boolean,
  extraBody?: Record<string, unknown>,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: gateway.model,
    messages: messages.map(normalizeOutboundMessage),
    temperature,
    stream,
  }
  // `model` already carries the suffix-stripped name; the effort travels as its
  // own top-level parameter (both stream and non-stream share this body).
  if (gateway.reasoningEffort !== undefined) body.reasoning_effort = gateway.reasoningEffort
  if (tools && tools.length > 0) {
    // OpenAI-compatible gateways require the { type: 'function', function:
    // { name, description, parameters } } wrapper (the flat LlmToolDef registry
    // shape would otherwise 400: `tools[0].type is invalid or missing`), AND
    // `parameters` must be a complete JSON Schema — `{ type: 'object',
    // properties, required }`. The bare property map would otherwise 400
    // (`schema must be ... got 'type': null`). Tools don't distinguish
    // required/optional, so all keys are required.
    body.tools = tools.map((tool) => ({
      type: 'function' as const,
      function: {
        name: tool.name,
        description: tool.description,
        parameters: {
          type: 'object',
          properties: tool.parameters,
          required: Object.keys(tool.parameters),
        },
      },
    }))
  }
  if (maxTokens !== undefined) body.max_tokens = maxTokens
  // Highest priority: `ALIVE_LLM_EXTRA` overrides every default above, but only
  // for keys on the sampling whitelist (LLM_EXTRA_ALLOWED_KEYS) — structural
  // fields (model/stream/messages/tools) are never overridable by operator config.
  if (extraBody && Object.keys(extraBody).length > 0) {
    for (const key of Object.keys(extraBody)) {
      if (LLM_EXTRA_ALLOWED_KEYS.includes(key)) body[key] = extraBody[key]
    }
  }
  return body
}

/** Request headers for the Makers AI Gateway (shared by blocking + streaming). */
function gatewayHeaders(gateway: GatewayEnv, conversationId: string, accept: string): Record<string, string> {
  return {
    authorization: `Bearer ${gateway.apiKey}`,
    'content-type': 'application/json',
    accept,
    // `x-gateway-quota-bypass: true` is inherited from the deepseek-harness
    // template and documented in README "已知限制" as UNVERIFIED against the
    // real gateway — keep it until deployment proves the gateway rejects or
    // ignores it, then delete this line.
    'x-gateway-quota-bypass': 'true',
    'makers-conversation-id': conversationId,
  }
}

/** Validate required gateway env; missing variables throw explicitly. */
export function requireGatewayEnv(context: MakersContext): GatewayEnv {
  const env = context.env ?? {}
  const apiKey = env.AI_GATEWAY_API_KEY?.trim() ?? ''
  const baseUrl = (env.AI_GATEWAY_BASE_URL ?? '').trim().replace(/\/+$/, '')
  if (!apiKey) throw new Error('Missing environment variable: AI_GATEWAY_API_KEY')
  if (!baseUrl) throw new Error('Missing environment variable: AI_GATEWAY_BASE_URL')
  const parsed = parseGatewayModel((env.AI_GATEWAY_MODEL ?? '').trim() || DEFAULT_MODEL)
  return { apiKey, baseUrl, model: parsed.modelName, reasoningEffort: parsed.reasoningEffort, contextWindow: parsed.contextWindow }
}

interface RawCompletion {
  choices?: Array<{
    message?: {
      content?: string | null
      reasoning_content?: string | null
      tool_calls?: Array<{
        id?: string
        type?: string
        function?: { name?: string; arguments?: string | Record<string, unknown> }
      }>
    }
    finish_reason?: string
  }>
}

function parseToolCalls(message: NonNullable<RawCompletion['choices']>[number]['message']): LlmToolCall[] {
  const calls = message?.tool_calls
  if (!Array.isArray(calls)) return []
  const parsed: LlmToolCall[] = []
  for (const call of calls) {
    if (!call || typeof call !== 'object' || !call.function) continue
    const name = call.function.name?.trim()
    if (!name) continue
    parsed.push({
      id: call.id || `call_${parsed.length + 1}`,
      name,
      arguments: call.function.arguments ?? '',
    })
  }
  return parsed
}

/** Parse model-provided args whether the gateway sent a JSON string or an object. */
export function safeParseArguments(raw: string | Record<string, unknown>): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try {
    const value: unknown = JSON.parse(raw)
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/* ------------------------------------------------------------------ */
/* Auto-retry on transient gateway failures (429 / 5xx / network)      */
/* ------------------------------------------------------------------ */

/**
 * Maximum automatic retries for a single LLM request. One attempt + up to 3
 * retries = 4 total tries before the last error is surfaced to the caller.
 */
export const LLM_RETRY_MAX = 3

/**
 * Fixed backoff schedule (ms) between retries, indexed by the retry ordinal:
 * 1st retry waits 2s, 2nd 5s, 3rd 10s. A response `Retry-After` header, when
 * present, overrides the fixed schedule for that specific retry. Tests inject
 * `[0, 0, 0]` via `setLlmRetryForTesting` so the suite never really sleeps.
 */
export const LLM_RETRY_BACKOFF_MS = [2000, 5000, 10000] as const

/** Retry policy consumed by every LLM request (defaults exported above). */
export interface LlmRetryPolicy {
  maxRetries: number
  backoffMs: readonly number[]
}

let activeRetryPolicy: LlmRetryPolicy = {
  maxRetries: LLM_RETRY_MAX,
  backoffMs: LLM_RETRY_BACKOFF_MS,
}

/** Test seam: short idle-timeout for the streaming silent timeout. Tests inject
 * a tiny value so the "30s of silence" path can be exercised without a real
 * sleep. Production uses `LLM_IDLE_TIMEOUT_MS` (30s). */
let activeIdleTimeoutMs: number = LLM_IDLE_TIMEOUT_MS

/**
 * Test seam: replace the streaming idle-timeout value (e.g. a few ms so a test
 * can force a silent stream to end without waiting 30s), or `null` to restore
 * the production default. Mirrors `setLlmRetryForTesting` — production never
 * calls this.
 */
export function setLlmIdleTimeoutForTesting(ms: number | null): void {
  activeIdleTimeoutMs = ms ?? LLM_IDLE_TIMEOUT_MS
}

/**
 * Test seam: replace the active retry policy (e.g. `{ maxRetries: 3,
 * backoffMs: [0, 0, 0] }`) so retries are instant, or `null` to restore the
 * production defaults. Mirrors `injectBlobStoreForTesting` — the production
 * path never calls this.
 */
export function setLlmRetryForTesting(policy: LlmRetryPolicy | null): void {
  activeRetryPolicy = policy ?? { maxRetries: LLM_RETRY_MAX, backoffMs: LLM_RETRY_BACKOFF_MS }
}

/** AbortError with the canonical name the transport silences. */
function abortError(): Error {
  const abort = new Error('Aborted')
  abort.name = 'AbortError'
  return abort
}

/**
 * Parse a `Retry-After` header into a wait duration in ms: an integer seconds
 * value (`Retry-After: 120`) or an HTTP-date (`Retry-After: Wed, 21 Oct 2026
 * 07:28:00 GMT`). Returns null when the header is absent/unparseable.
 */
function parseRetryAfter(value: string | undefined): number | null {
  const trimmed = value?.trim() ?? ''
  if (!trimmed) return null
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000
  const at = Date.parse(trimmed)
  if (Number.isFinite(at)) {
    const delay = at - Date.now()
    return delay > 0 ? delay : 0
  }
  return null
}

/** Error carrying the optional gateway `Retry-After` wait (ms). */
interface LlmHttpError extends Error {
  retryAfterMs?: number
}

/**
 * Build the canonical gateway error message (`AI gateway HTTP <status>: ...`)
 * and attach a parsed `Retry-After` wait when the response carried one.
 */
function gatewayHttpError(status: number, body: string, retryAfter: string | undefined): Error {
  const error = new Error(`AI gateway HTTP ${status}${body ? `: ${body.slice(0, 300)}` : ''}`)
  const retryAfterMs = parseRetryAfter(retryAfter)
  if (retryAfterMs !== null) (error as LlmHttpError).retryAfterMs = retryAfterMs
  return error
}

/**
 * True when an error is worth retrying: HTTP 429 (rate-limited), HTTP
 * 500/502/503/504 (gateway transient), or a network-layer fetch failure
 * (`TypeError`). Client errors (400/401/403/404), AbortError (user cancel /
 * timeout) and configuration errors (missing env) are NEVER retried.
 */
function isRetryableError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error.name === 'AbortError') return false
  const statusMatch = /^AI gateway HTTP (\d+)/.exec(error.message)
  if (statusMatch) {
    const status = Number(statusMatch[1])
    return status === 429 || status === 500 || status === 502 || status === 503 || status === 504
  }
  return error instanceof TypeError
}

/** Append `(retried N times)` to the error message after retry exhaustion. */
function withRetrySuffix(error: Error, retried: number): Error {
  const message = error.message
  const statusMatch = /^(AI gateway HTTP \d+)/.exec(message)
  if (statusMatch) {
    const out = new Error(`${statusMatch[1]} (retried ${retried} times)${message.slice(statusMatch[1].length)}`)
    out.name = error.name
    return out
  }
  const out = new Error(`${message} (retried ${retried} times)`)
  out.name = error.name
  return out
}

/** Wait `ms` (no-op when 0), aborting immediately if `signal` fires. */
async function waitForRetry(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (ms <= 0) return
  await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const onAbort = () => {
      if (timer !== undefined) clearTimeout(timer)
      reject(abortError())
    }
    if (signal?.aborted) {
      reject(abortError())
      return
    }
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Run `attempt`, retrying transient failures (`isRetryableError`) up to
 * `maxRetries` times with the configured backoff (or a `Retry-After` override).
 * The caller's `signal` is honored between attempts. The last error is rethrown
 * with a `(retried N times)` suffix once the budget is exhausted.
 */
async function withLlmRetry<T>(attempt: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  const policy = activeRetryPolicy
  let lastError: unknown = null
  let retried = 0
  let lastWasRetryable = false
  for (let attemptIndex = 0; ; attemptIndex += 1) {
    if (signal?.aborted) throw abortError()
    try {
      return await attempt()
    } catch (error) {
      lastError = error
      lastWasRetryable = isRetryableError(error)
      if (!lastWasRetryable || attemptIndex >= policy.maxRetries) break
      retried += 1
      const retryAfterMs = (error as LlmHttpError).retryAfterMs
      const delay =
        retryAfterMs ?? policy.backoffMs[attemptIndex] ?? policy.backoffMs[policy.backoffMs.length - 1] ?? 0
      await waitForRetry(delay, signal)
    }
  }
  if (lastWasRetryable && retried > 0 && lastError instanceof Error) {
    throw withRetrySuffix(lastError, retried)
  }
  throw lastError
}

async function singleCall(
  context: MakersContext,
  conversationId: string,
  messages: LlmMessage[],
  tools: LlmToolDef[] | undefined,
  signal: AbortSignal | undefined,
  temperature: number,
  maxTokens: number | undefined,
): Promise<{ content: string; reasoning: string; toolCalls: LlmToolCall[] }> {
  const gateway = requireGatewayEnv(context)
  // `buildChatBody` re-applies the strict-serif normalization (role-derived
  // `name` + OpenAI-standard `tool_calls` wrappers) exactly as before, so
  // the upstream payload shape never changes across retries. `ALIVE_LLM_EXTRA`
  // (request-parameter passthrough) is merged last, overriding every default.
  const body = buildChatBody(gateway, messages, tools, temperature, maxTokens, false, parseLlmExtraEnv(context))
  return withLlmRetry(() => singleCallAttempt(gateway, conversationId, body, signal), signal)
}

/** One non-streaming request attempt; each attempt owns its own timeout. */
async function singleCallAttempt(
  gateway: GatewayEnv,
  conversationId: string,
  body: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<{ content: string; reasoning: string; toolCalls: LlmToolCall[] }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), LLM_TIMEOUT_MS)
  if (signal?.aborted) controller.abort()
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    const response = await fetch(`${gateway.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: gatewayHeaders(gateway, conversationId, 'application/json'),
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw gatewayHttpError(response.status, text, response.headers.get('retry-after') ?? undefined)
    }
    const payload = (await response.json()) as RawCompletion
    const message = payload.choices?.[0]?.message
    return {
      content: message?.content ?? '',
      reasoning: typeof message?.reasoning_content === 'string' ? message.reasoning_content : '',
      toolCalls: parseToolCalls(message),
    }
  } catch (error) {
    if (controller.signal.aborted) {
      const abort = new Error('LLM request aborted')
      abort.name = 'AbortError'
      throw abort
    }
    throw error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * Run a bounded chat-completion loop. When the model requests tool calls and a
 * runner is provided, each call is executed and fed back as a role:"tool"
 * message. Never loops more than `maxTurns` times.
 */
export async function chatCompletion(options: ChatOptions): Promise<ChatResult> {
  const {
    context,
    conversationId,
    messages,
    tools,
    toolRunner,
    signal,
    temperature = 0.6,
    maxTokens,
    stripToolMedia = false,
  } = options
  const maxTurns = Math.max(1, options.maxTurns ?? DEFAULT_MAX_TURNS)
  const accumulateText = options.accumulateText === true

  const current: LlmMessage[] = messages.map((message) => ({ ...message }))
  const toolResults: ToolRunRecord[] = []
  // Files the agent asked to deliver to the user (via send_file_to_user), in
  // call order. Surfaced through ChatResult.files for the /chat response.
  const files: DeliverFile[] = []
  // Every round's spoken text is preserved (mirrors the streaming chat loop)
  // when `accumulateText` is set, so the JSON path never loses the
  // intermediate half-sentences that precede a tool round.
  const parts: string[] = []
  // DeepSeek thinking accumulates across every round so the persisted assistant
  // record can carry the whole reasoning chain (heartbeat/compact ignore it).
  const reasoningParts: string[] = []
  // Per-round archive records power the chatlog turn timeline (思考 per round,
  // tools tagged with their round) on the non-streaming path.
  const turnRecords: ChatTurnArchive[] = []
  let turns = 0
  // Cumulative tool-result回填 budget (P1-2): stop growing `current` once the
  // total exceeds TOOL_RESULT_CONTEXT_BUDGET so a long tool loop can't explode
  // the model context.
  let toolResultBytes = 0

  while (turns < maxTurns) {
    if (signal?.aborted) throwAbort()
    turns += 1
    // Fold interrupt-queue user messages into this LLM request (feature ②).
    // The queue is drained here (before EVERY request) so a message that arrived
    // mid-turn joins the next thinking round instead of starting a competing turn.
    if (options.drainMessages) {
      const drained = await options.drainMessages(current)
      if (drained.length > 0) current.push(...drained)
    }
    // Last round: tools are withheld so the model MUST answer in words — it
    // can't end the conversation with a tool call.
    const roundTools = turns >= maxTurns ? [] : tools
    let content: string
    let reasoning: string
    let toolCalls: LlmToolCall[]
    try {
      ;({ content, reasoning, toolCalls } = await singleCall(
        context,
        conversationId,
        current,
        roundTools,
        signal,
        temperature,
        maxTokens,
      ))
    } catch (error) {
      // Interrupt == normal answer (silent-timeout semantics): when a SINGLE
      // call times out (its own AbortError, `LLM request aborted`) mid-loop it
      // must NOT turn the whole request into an error. Whatever was already
      // generated (prior rounds' prose/reasoning, or for accumulateText callers
      // every kept intermediate sentence) is returned as the model's final
      // answer and the loop ends — the caller persists it as a normal assistant
      // reply. An external/wall-clock abort (`Aborted`) or a genuine
      // gateway/network failure is NOT swallowed and still propagates.
      if (
        error instanceof Error &&
        error.name === 'AbortError' &&
        error.message === 'LLM request aborted' &&
        !signal?.aborted
      ) {
        const reasoningAll = reasoningParts.join('')
        if (!accumulateText) {
          const last = current.filter((message) => message.role === 'assistant').at(-1)
          return { text: textOf(last), turns, toolResults, reasoning: reasoningAll, turnRecords, files }
        }
        return { text: parts.join(''), turns, toolResults, reasoning: reasoningAll, turnRecords, files }
      }
      throw error
    }

    // Keep whatever the model said this round. An empty-text round (model only
    // emits tool_calls, no prose) must not affect later rounds.
    if (accumulateText && content.trim()) parts.push(content.trim())
    if (reasoning.trim()) reasoningParts.push(reasoning.trim())

    // No tool work left, or no runner to do it: return the final assistant text.
    // On the final round tools are withheld (roundTools === []), so even if the
    // model (or a stub) still returns tool_calls, they are IGNORED — the turn
    // must end in words.
    if (toolCalls.length === 0 || !toolRunner || turns >= maxTurns) {
      const reasoningAll = reasoningParts.join('')
      turnRecords.push({
        turn: turns,
        text: content,
        reasoning: reasoning.trim() || undefined,
        toolResults: [],
      })
      if (!accumulateText) {
        return { text: content, turns, toolResults, reasoning: reasoningAll, turnRecords, files }
      }
      // Natural end: the accumulated spoken text, or '' when the model produced
      // nothing at all (the chat endpoint maps '' to '（模型没有输出正文）').
      return { text: parts.join(''), turns, toolResults, reasoning: reasoningAll, turnRecords, files }
    }

    // Per-round cap (P1-1): the assistant message and the execution loop share
    // the SAME truncated array, so a round that requests more tools than the
    // budget (resolveMaxTools) never leaves dangling `tool_calls` on the wire —
    // every id the next request sees has a matching role:'tool' result.
    const callsToRun = toolCalls.slice(0, resolveMaxTools(context))
    const assistantMessage: LlmMessage = { role: 'assistant', content, tool_calls: callsToRun }
    current.push(assistantMessage)
    const roundResults: ToolRunRecord[] = []
    // Cumulative tool-result budget (P1-2): tools still EXECUTE (the real work
    // happens), but their results stop being回填 into `current` once the budget
    // is spent, and the turn winds down instead of starting another request.
    let budgetExceeded = false
    for (const call of callsToRun) {
      // Abort checkpoint before every tool so the turn budget covers tool
      // execution, not just the LLM fetch (play's 100s controller signal).
      if (signal?.aborted) throwAbort()
      const args = safeParseArguments(call.arguments)
      const result = await toolRunner(call.name, args, signal).catch((error: unknown): {
        content: string
        isError: boolean
        declined?: boolean
        declineReason?: string
        deliverFile?: DeliverFile
      } => ({
        content: error instanceof Error ? `Tool error: ${error.message}` : `Tool error: ${String(error)}`,
        isError: true,
      }))
      // decline_response (feature ③): end the turn NOW, no assistant text. The
      // caller persists the declined context row + chatlog record; _llm never
      // touches the store. The remaining tool calls of this round are NOT run.
      if (result.declined) {
        turnRecords.push({
          turn: turns,
          text: content,
          reasoning: reasoning.trim() || undefined,
          toolResults: roundResults,
        })
        const reasoningAll = reasoningParts.join('')
        return {
          text: '',
          turns,
          toolResults,
          reasoning: reasoningAll,
          turnRecords,
          declined: true,
          declinedContent: result.declineReason,
          files,
        }
      }
      // send_file_to_user: register the deliver intent (the /chat response
      // turns it into a file event / files field at the end of the turn).
      if (result.deliverFile) files.push(result.deliverFile)
      const text = clampForModel(result.content)
      const run: ToolRunRecord = {
        name: call.name,
        args,
        isError: result.isError === true,
        content: text,
      }
      toolResults.push(run)
      roundResults.push(run)
      if (!budgetExceeded && toolResultBytes + text.length > TOOL_RESULT_CONTEXT_BUDGET) {
        budgetExceeded = true
      }
      if (!budgetExceeded) {
        toolResultBytes += text.length
        current.push({
          role: 'tool',
          tool_call_id: call.id,
          name: call.name,
          // A media-bearing result (blob_read/workspace_read `asMedia`) is
          // composed into a multimodal content array so the next round can see
          // the image; the persisted `run.content` stays text-only. On a
          // vision-degraded retry (`stripToolMedia`) the media is dropped.
          content: toolResultContent(result, !stripToolMedia),
        })
      }
    }
    // The budget+ tools were cut this round — tell the model so it knows the
    // work was NOT done (P2-5). Only when a truncation actually happened.
    if (toolCalls.length > callsToRun.length) {
      current.push(truncatedToolsNote(resolveMaxTools(context), toolCalls.length))
    }
    turnRecords.push({
      turn: turns,
      text: content,
      reasoning: reasoning.trim() || undefined,
      toolResults: roundResults,
    })

    // Context budget spent (P1-2): wind down now — this round's prose is the
    // final reply and no further gateway request is made.
    const reasoningAll = reasoningParts.join('')
    if (budgetExceeded) {
      if (!accumulateText) {
        const last = current.filter((message) => message.role === 'assistant').at(-1)
        return { text: textOf(last), turns, toolResults, reasoning: reasoningAll, turnRecords, files }
      }
      // Accumulated mode keeps every intermediate sentence; a tool-only round
      // with nothing spoken gets the neutral note (same wording as streaming),
      // never a misleading empty reply.
      return { text: parts.join('') || TOOL_ONLY_REPLY_NOTE, turns, toolResults, reasoning: reasoningAll, turnRecords, files }
    }
  }

  // Unreachable when maxTurns >= 1 (the loop always returns), kept for TS.
  const reasoningAll = reasoningParts.join('')
  if (!accumulateText) {
    const last = current.filter((message) => message.role === 'assistant').at(-1)
    return { text: textOf(last), turns, toolResults, reasoning: reasoningAll, turnRecords, files }
  }
  return { text: parts.join(''), turns, toolResults, reasoning: reasoningAll, turnRecords, files }
}

/** Model-reply text from a message; multimodal array content yields ''. */
function textOf(message: { content?: LlmContent } | undefined): string {
  const content = message?.content
  return typeof content === 'string' ? content : ''
}

/**
 * @deprecated Legacy signal used when the streaming path aborted on tool calls
 * and fell back to a non-streaming completion. Chat now streams the full
 * tool-loop (tool_call/tool_result events + continued streaming), so this class
 * is kept only for backward-compat imports and is no longer thrown.
 */
export class StreamToolCallsError extends Error {
  name = 'StreamToolCallsError'
  constructor() {
    super('Model requested tool calls during streaming; fall back to a non-streaming completion.')
  }
}

export interface StreamChatCompletionOptions {
  context: MakersContext
  conversationId: string
  messages: LlmMessage[]
  /**
   * Tool definitions are SENT so the model may still choose to act. Unlike the
   * legacy behaviour (abort + non-streaming fallback), `tool_calls` deltas are
   * accumulated across chunks and delivered to `onToolCalls` exactly once when
   * the stream ends with model-requested tool calls. The host is responsible
   * for executing the tools and starting the next streaming round.
   */
  tools?: LlmToolDef[]
  signal?: AbortSignal
  temperature?: number
  maxTokens?: number
  /** Called with each decoded content delta exactly once, in order. */
  onDelta: (text: string) => void
  /**
   * Called with each decoded `reasoning_content` delta (DeepSeek thinking) exactly
   * once, in order. Optional: callers that don't render thinking can omit it.
   */
  onReasoning?: (reasoning: string) => void
  /**
   * Called exactly once when the stream ends with model-requested tool calls:
   * the incremental `tool_calls` deltas are re-assembled per index into
   * complete `LlmToolCall[]` entries. Not called when the model replies
   * without tools.
   */
  onToolCalls?: (toolCalls: LlmToolCall[]) => void
}

export interface StreamChatResult {
  text: string
  /** Complete tool calls requested by the model (empty when the reply is text-only). */
  toolCalls: LlmToolCall[]
}

/** One decoded tool_call delta from a stream chunk (arguments are partial). */
interface StreamToolCallDelta {
  index?: number
  id?: string
  name?: string
  arguments?: string
}

/** One decoded SSE chunk from the gateway stream. */
interface StreamDelta {
  content: string | null
  reasoning: string | null
  toolCallDeltas: StreamToolCallDelta[]
}

/**
 * Extract the content delta, the reasoning_content delta and any tool_call
 * deltas from one chunk. `content` and `reasoning_content` are both
 * OpenAI-standard string deltas (DeepSeek V4 streams thinking ahead of the
 * final answer in `delta.reasoning_content`); they are accumulated and
 * delivered independently. `delta.tool_calls` entries are per-index deltas —
 * `arguments` arrives as an incremental string across multiple chunks and is
 * stitched together by the stream loop.
 */
function extractStreamDelta(parsed: unknown): StreamDelta {
  if (!parsed || typeof parsed !== 'object') return { content: null, reasoning: null, toolCallDeltas: [] }
  const chunk = parsed as {
    choices?: Array<{ delta?: { content?: unknown; reasoning_content?: unknown; tool_calls?: unknown } }>
  }
  const delta = chunk.choices?.[0]?.delta
  if (!delta) return { content: null, reasoning: null, toolCallDeltas: [] }
  const content = typeof delta.content === 'string' && delta.content.length > 0 ? delta.content : null
  const reasoning =
    typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0
      ? delta.reasoning_content
      : null
  const toolCallDeltas: StreamToolCallDelta[] = []
  if (Array.isArray(delta.tool_calls)) {
    for (const raw of delta.tool_calls) {
      if (!raw || typeof raw !== 'object') continue
      const call = raw as {
        index?: unknown
        id?: unknown
        function?: { name?: unknown; arguments?: unknown }
      }
      const index = typeof call.index === 'number' ? call.index : undefined
      const id = typeof call.id === 'string' && call.id ? call.id : undefined
      const name = typeof call.function?.name === 'string' && call.function.name ? call.function.name : undefined
      let args: string | undefined
      const rawArgs = call.function?.arguments
      if (typeof rawArgs === 'string') {
        args = rawArgs
      } else if (rawArgs !== undefined && rawArgs !== null && typeof rawArgs === 'object') {
        // Some gateways send the complete arguments as an object on the first
        // delta; stringify once so the accumulator never mixes shapes.
        args = JSON.stringify(rawArgs)
      }
      toolCallDeltas.push({ index, id, name, arguments: args })
    }
  }
  return { content, reasoning, toolCallDeltas }
}

/**
 * Re-assemble per-index tool_call deltas into complete `LlmToolCall[]` entries
 * sorted by their stream index. Each delta may carry the id/name once (first
 * chunk) and a partial `arguments` string that is appended across chunks.
 */
function buildAccumulatedToolCalls(
  accumulator: Map<number, { id: string; name: string; arguments: string }>,
): LlmToolCall[] {
  return [...accumulator.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, call]) => ({ ...call }))
    .filter((call) => call.name.trim().length > 0)
    .map((call, index) => ({ id: call.id || `call_${index + 1}`, name: call.name, arguments: call.arguments }))
}

/**
 * Stream a single chat-completion request from the Makers AI Gateway
 * (`stream: true`). Parses SSE `data:` frames from the response body, feeds
 * each `choices[0].delta.content` to `onDelta` and each
 * `choices[0].delta.reasoning_content` (DeepSeek thinking) to `onReasoning`,
 * accumulates the full text in `{ text }`, and — when the model requests tool
 * calls — stitches the incremental `tool_calls` deltas into complete entries,
 * delivers them once to `onToolCalls`, and returns them in `{ toolCalls }`.
 * Reasoning is callback-only (never persisted/accumulated into the result).
 * Frames are split across arbitrary byte boundaries, `[DONE]` (or
 * end-of-stream) terminates the read, non-2xx responses throw with the status
 * + body snippet, and the caller's `signal` / the LLM timeout abort the request
 * like the blocking path.
 */
export async function streamChatCompletion(options: StreamChatCompletionOptions): Promise<StreamChatResult> {
  const { context, conversationId, messages, tools, signal, temperature = 0.6, maxTokens, onDelta, onReasoning, onToolCalls } = options
  const gateway = requireGatewayEnv(context)
  // `ALIVE_LLM_EXTRA` (request-parameter passthrough) is merged last, so it
  // overrides the hard-coded temperature / maxTokens defaults on the stream body.
  const body = buildChatBody(gateway, messages, tools, temperature, maxTokens, true, parseLlmExtraEnv(context))
  // Retry only the fetch + status check: once the gateway accepts the request
  // (2xx) the stream begins, and a mid-stream failure is NEVER retried — it
  // propagates to the caller (existing behaviour). Each fetch attempt owns its
  // own LLM_TIMEOUT_MS timer so a retried request starts fresh.
  const response = await withLlmRetry(
    () => streamFetchOnce(gateway, conversationId, body, signal),
    signal,
  )
  if (!response.body) throw new Error('AI gateway streaming response had no body.')
  return readStreamResponse(response.body, signal, onDelta, onReasoning, onToolCalls)
}

/** One streaming fetch attempt: POST + status check, own timeout. Returns an OK response. */
async function streamFetchOnce(
  gateway: GatewayEnv,
  conversationId: string,
  body: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), LLM_TIMEOUT_MS)
  if (signal?.aborted) controller.abort()
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const response = await fetch(`${gateway.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: gatewayHeaders(gateway, conversationId, 'text/event-stream'),
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw gatewayHttpError(response.status, text, response.headers.get('retry-after') ?? undefined)
    }
    return response
  } catch (error) {
    if (controller.signal.aborted) {
      const abort = new Error('LLM request aborted')
      abort.name = 'AbortError'
      throw abort
    }
    throw error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * Drain an accepted SSE stream into `onDelta` / `onReasoning` / `onToolCalls`.
 * Runs a SILENT timeout (`LLM_IDLE_TIMEOUT_MS`): the stream is only ended when
 * NO content / reasoning / tool_call delta arrives for that long — a steady
 * stream of output is never interrupted, however long it runs. When the idle
 * timeout fires, whatever text already streamed is returned as the model's
 * NORMAL answer (`{ text, toolCalls: [] }`, onToolCalls skipped) so the caller
 * persists the half-said sentence as a real assistant reply rather than an
 * error. A mid-stream gateway failure still throws (no retry — deltas may
 * already have been delivered); the external `signal` abort still throws.
 */
async function readStreamResponse(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
  onDelta: (text: string) => void,
  onReasoning: ((reasoning: string) => void) | undefined,
  onToolCalls: ((toolCalls: LlmToolCall[]) => void) | undefined,
): Promise<StreamChatResult> {
  const controller = new AbortController()
  if (signal?.aborted) controller.abort()
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  // Silent timeout: fired only after LLM_IDLE_TIMEOUT_MS of NO output delta.
  // On fire the stream is ended normally (the reader is cancelled and the loop
  // breaks out to the normal return), NOT aborted — so the accumulated text is
  // treated as the model's answer instead of an error.
  let idleExpired = false
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  const armIdle = (): void => {
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      idleExpired = true
      if (reader) {
        try {
          void reader.cancel()
        } catch {
          /* reader already closed/errored */
        }
      }
    }, activeIdleTimeoutMs)
  }

  try {
    reader = body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let text = ''
    const toolCallAccumulator = new Map<number, { id: string; name: string; arguments: string }>()
    armIdle()

    outer: while (true) {
      if (controller.signal.aborted) throwAbort()
      let chunk: ReadableStreamReadResult<Uint8Array>
      try {
        chunk = await reader.read()
      } catch (error) {
        // The idle timer cancelled the reader to end a silent stream normally.
        if (idleExpired) break
        throw error
      }
      if (idleExpired) break
      const { done, value } = chunk
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      let sawDelta = false
      for (const line of lines) {
        const clean = line.trim()
        if (!clean.startsWith('data:')) continue
        const payload = clean.slice('data:'.length).trim()
        if (!payload) continue
        if (payload === '[DONE]') break outer
        let parsed: unknown
        try {
          parsed = JSON.parse(payload)
        } catch {
          continue
        }
        const delta = extractStreamDelta(parsed)
        for (const toolCallDelta of delta.toolCallDeltas) {
          sawDelta = true
          const index = toolCallDelta.index ?? 0
          const current = toolCallAccumulator.get(index) ?? { id: '', name: '', arguments: '' }
          if (toolCallDelta.id) current.id = current.id || toolCallDelta.id
          if (toolCallDelta.name) current.name = toolCallDelta.name
          if (toolCallDelta.arguments) current.arguments += toolCallDelta.arguments
          toolCallAccumulator.set(index, current)
        }
        if (delta.reasoning && onReasoning) {
          onReasoning(delta.reasoning)
          sawDelta = true
        }
        if (delta.content) {
          text += delta.content
          onDelta(delta.content)
          sawDelta = true
        }
      }
      // Any output this chunk resets the silent clock from the last delta.
      if (sawDelta) armIdle()
    }
    if (idleExpired) {
      // A silent timeout ended the stream: the half-said text is the answer and
      // any in-progress tool calls are discarded (we can't know they're complete).
      return { text, toolCalls: [] }
    }
    const toolCalls = buildAccumulatedToolCalls(toolCallAccumulator)
    if (toolCalls.length > 0 && onToolCalls) onToolCalls(toolCalls)
    return { text, toolCalls }
  } catch (error) {
    if (controller.signal.aborted) {
      const abort = new Error('LLM request aborted')
      abort.name = 'AbortError'
      throw abort
    }
    throw error
  } finally {
    if (reader) {
      try {
        await reader.cancel()
      } catch {
        /* reader already closed/errored */
      }
    }
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    signal?.removeEventListener('abort', onAbort)
  }
}

function throwAbort(): never {
  const abort = new Error('Aborted')
  abort.name = 'AbortError'
  throw abort
}

function clampForModel(text: string): string {
  const MAX = 4_000
  return text.length <= MAX ? text : `${text.slice(0, MAX)}…[truncated]`
}
