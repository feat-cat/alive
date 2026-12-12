/**
 * Do-not-disturb (免打扰) — the agent's own quiet switch.
 *
 * The AI can set a DND window (`dnd_set`), clear it (`dnd_clear`) or inspect it
 * (`dnd_get`). While a window is active, incoming messages whose `source` is in
 * the blocked set are NOT answered immediately: they are still persisted to the
 * store + chatlog (so they enter context and are handled with the next user
 * turn), but the request returns a short "blocked" acknowledgement instead of
 * running the LLM.
 *
 * Sources: `user` (default when the request carries no source), `heartbeat`,
 * `timer` (cf-mcp's scheduled system messages). The decision uses ONLY the
 * request body's `source` field — message prefixes like `[system: timer]` stay
 * as human/AI-readable markers and are never parsed.
 *
 * State lives in Blob under `_internal/dnd.json` (system-reserved, AI-invisible
 * and AI-untouchable — accessed via `_internal.ts`, never the AI blob tools).
 * An expired window reads as "no DND" (the key may be left in place until the
 * next set/clear; `dnd_get` masks it as absent).
 */
import { type MakersContext } from './_shared.ts'
import { deleteInternalKey, readInternalText, writeInternalText } from './_internal.ts'

/** Blob key holding the DND state. */
export const DND_BLOB_KEY = '_internal/dnd.json'

/** Message sources the agent can block. `user` is the default/fallback. */
export type DndSource = 'user' | 'heartbeat' | 'timer'

/** All blockable sources, in a stable order for display / full-block default. */
export const DND_SOURCES: readonly DndSource[] = ['user', 'heartbeat', 'timer']

/** Persisted DND state (`_internal/dnd.json`). */
export interface DndState {
  /** Epoch ms when the window ends. */
  expiresAt: number
  /** Blocked sources; empty means "nothing blocked" (still stores the window). */
  blocked: DndSource[]
  /** Optional human/AI-readable reason. */
  reason?: string
}

/** Maximum DND window length (12h). A longer durationSeconds is clamped down. */
export const DND_MAX_SECONDS = 12 * 60 * 60

const DND_REASON_MAX = 200

/** Parse `_internal/dnd.json`; returns null when absent/malformed/expired. */
export async function readDndState(context: MakersContext): Promise<DndState | null> {
  try {
    const raw = await readInternalText(context, DND_BLOB_KEY)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    const expiresAt = typeof record.expiresAt === 'number' ? record.expiresAt : Number(record.expiresAt)
    if (!Number.isFinite(expiresAt)) return null
    if (Date.now() > expiresAt) return null
    const blocked = Array.isArray(record.blocked)
      ? record.blocked.filter((item): item is DndSource => DND_SOURCES.includes(item as DndSource))
      : []
    const reason = typeof record.reason === 'string' && record.reason.trim() ? record.reason.trim().slice(0, DND_REASON_MAX) : undefined
    return { expiresAt, blocked, ...(reason ? { reason } : {}) }
  } catch {
    return null
  }
}

/**
 * Normalize a `blocked` argument (an array of source names). Unknown names are
 * dropped; empty / missing becomes the FULL default (all three sources), which
 * is what "设置免打扰" without specifics means. Non-array garbage also falls
 * back to the full default rather than silently blocking nothing.
 */
export function normalizeBlocked(value: unknown): DndSource[] {
  if (!Array.isArray(value)) return [...DND_SOURCES]
  const chosen = value.filter((item): item is DndSource => DND_SOURCES.includes(item as DndSource))
  return chosen.length > 0 ? [...new Set(chosen)] : [...DND_SOURCES]
}

/**
 * Resolve the DND window end (epoch ms) from the tool arguments:
 * `durationSeconds` takes precedence, clamped to [1, DND_MAX_SECONDS];
 * `expiresAt` (ISO timestamp or epoch ms) must be in the future and within
 * DND_MAX_SECONDS from now (longer is clamped to the cap). When neither is
 * given, defaults to `durationSeconds = DND_MAX_SECONDS` (12h).
 * Returns null when `expiresAt` is invalid (unparseable / not in the future).
 */
export function resolveDndExpiry(
  args: { durationSeconds?: unknown; expiresAt?: unknown },
  now = Date.now(),
): number | null {
  const rawDuration = args.durationSeconds
  if (typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration > 0) {
    const seconds = Math.min(Math.max(Math.round(rawDuration), 1), DND_MAX_SECONDS)
    return now + seconds * 1000
  }
  const rawExpires = args.expiresAt
  if (typeof rawExpires === 'string' && rawExpires.trim()) {
    const parsed = Date.parse(rawExpires.trim())
    if (!Number.isFinite(parsed) || parsed <= now) return null
    return Math.min(parsed, now + DND_MAX_SECONDS * 1000)
  }
  if (typeof rawExpires === 'number' && Number.isFinite(rawExpires) && rawExpires > now) {
    return Math.min(rawExpires, now + DND_MAX_SECONDS * 1000)
  }
  // No duration and no (valid) expiresAt → the full 12h default window.
  return now + DND_MAX_SECONDS * 1000
}

/** Persist a DND state. Never throws — a Blob failure returns false. */
export async function writeDndState(context: MakersContext, state: DndState): Promise<boolean> {
  try {
    await writeInternalText(context, DND_BLOB_KEY, JSON.stringify(state))
    return true
  } catch {
    return false
  }
}

/** `dnd_set` tool logic: apply the requested window and return a description. */
export async function applyDndSet(
  context: MakersContext,
  args: Record<string, unknown>,
  now = Date.now(),
): Promise<{ content: string; isError?: boolean }> {
  const expiry = resolveDndExpiry(args, now)
  if (expiry === null) {
    return { content: 'dnd_set "expiresAt" 必须是未来的时间（ISO 时间戳或毫秒时间戳）。', isError: true }
  }
  const blocked = normalizeBlocked(args.blocked)
  const reason = typeof args.reason === 'string' && args.reason.trim()
    ? args.reason.trim().slice(0, DND_REASON_MAX)
    : undefined
  const state: DndState = { expiresAt: expiry, blocked, ...(reason ? { reason } : {}) }
  const saved = await writeDndState(context, state)
  if (!saved) return { content: 'dnd_set 保存失败：Blob 不可用。', isError: true }
  const blockedText = blocked.join('、')
  const reasonText = reason ? `，原因：${reason}` : ''
  const remaining = Math.max(0, Math.ceil((expiry - now) / 1000))
  return {
    content: `免打扰已开启：屏蔽 ${blockedText}，持续约 ${Math.ceil(remaining / 60)} 分钟（截止 ${new Date(expiry).toISOString()}）${reasonText}。`,
  }
}

/** `dnd_clear` tool logic: remove `_internal/dnd.json`. */
export async function applyDndClear(context: MakersContext): Promise<{ content: string; isError?: boolean }> {
  try {
    await deleteInternalKey(context, DND_BLOB_KEY)
    return { content: '免打扰已关闭。' }
  } catch (error) {
    return { content: error instanceof Error ? error.message : String(error), isError: true }
  }
}

/** `dnd_get` tool logic: report the current window, or "none" when expired. */
export async function applyDndGet(context: MakersContext): Promise<{ content: string; isError?: boolean }> {
  const state = await readDndState(context)
  if (!state) return { content: '当前无免打扰。' }
  const remaining = Math.max(0, Math.ceil((state.expiresAt - Date.now()) / 1000))
  const blockedText = state.blocked.length > 0 ? state.blocked.join('、') : '（无）'
  const reasonText = state.reason ? `，原因：${state.reason}` : ''
  return {
    content: `免打扰进行中：屏蔽 ${blockedText}，剩余约 ${Math.ceil(remaining / 60)} 分钟（截止 ${new Date(state.expiresAt).toISOString()}）${reasonText}。`,
  }
}

/**
 * Source classification for an incoming request — ONLY the body `source` field
 * is consulted (plan B; message prefixes are never parsed). `timer` and
 * `heartbeat` map directly; anything else / missing defaults to `user`.
 *
 * This is the PURE body parser. Trust enforcement (S-1) happens in
 * `resolveRequestSource`, which additionally requires the shared
 * `x-source-token` header to match `ALIVE_SOURCE_TOKEN` before admitting
 * `timer`/`heartbeat` when that secret is configured.
 */
export function sourceFromBody(body: unknown): DndSource {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const source = (body as Record<string, unknown>).source
    if (source === 'timer' || source === 'heartbeat') return source
  }
  return 'user'
}

/**
 * S-1: the shared secret that vouches for a machine-originated `source`
 * (`timer`/`heartbeat` from cf-mcp). Read from `context.env.ALIVE_SOURCE_TOKEN`.
 */
export function sourceToken(context: MakersContext): string {
  const value = context.env?.ALIVE_SOURCE_TOKEN
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * True when the request carries a valid source token. The header is read
 * case-insensitively (`x-source-token`), matching the cf-mcp sender; values are
 * compared exactly (case-sensitive). Unset/empty secret always fails — callers
 * then fall back to the legacy "trust the body" behavior for local dev.
 */
export function hasValidSourceToken(context: MakersContext): boolean {
  const expected = sourceToken(context)
  if (!expected) return false
  const headers = context.request?.headers
  const headerValue = headers && typeof headers === 'object'
    ? (headers['x-source-token'] ?? headers['X-Source-Token'])
    : undefined
  const provided = Array.isArray(headerValue) ? String(headerValue[0] ?? '') : typeof headerValue === 'string' ? headerValue : ''
  return provided.trim() === expected
}

/**
 * Endpoint-facing source resolution (S-1 trust model).
 *
 * - `ALIVE_SOURCE_TOKEN` NOT configured (local dev / legacy): `sourceFromBody`
 *   decides — `timer`/`heartbeat` in the body are trusted as-is.
 * - `ALIVE_SOURCE_TOKEN` configured (production): `timer`/`heartbeat` are only
 *   admitted when the request also carries `x-source-token` equal to the
 *   secret; otherwise the source is downgraded to `user`. This stops a bearer-
 *   token-holder (or an unauthenticated public caller, see ALIVE_AUTH_TOKEN)
 *   from spoofing `heartbeat`/`timer` to bypass DND or burn LLM spend.
 */
export function resolveRequestSource(context: MakersContext, body: unknown): DndSource {
  const raw = sourceFromBody(body)
  if (raw === 'user') return 'user'
  const expected = sourceToken(context)
  if (!expected) return raw // no token configured: legacy dev behavior, trust the body
  if (hasValidSourceToken(context)) return raw
  return 'user'
}

/** True when the given source is currently blocked by an active DND window. */
export async function isSourceBlocked(context: MakersContext, source: DndSource): Promise<boolean> {
  const state = await readDndState(context)
  if (!state) return false
  return state.blocked.includes(source)
}
