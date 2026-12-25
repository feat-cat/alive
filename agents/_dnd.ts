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
 * `timer` (alive-timekit-mcp's scheduled system messages). The blockable source
 * set is operator-configurable via `ALIVE_DND_SOURCES` (defaults to
 * `user,heartbeat,timer`). The decision uses ONLY the request body's `source`
 * field — message prefixes like `[system: timer]` stay as human/AI-readable
 * markers and are never parsed.
 *
 * `ALIVE_DND_SOURCES` semantics: comma-separated. If the list contains `none`
 * ANYWHERE (alone or mixed, e.g. `timer,none`, `none,mail`), DND is FULLY
 * disabled — no `dnd_set` / `dnd_clear` / `dnd_get` tools are registered for the
 * AI and no incoming message is ever blocked. `none` wins over every other
 * source (highest-priority disable marker, unambiguous). Unset/empty falls back
 * to the default set above and DND is enabled; any other non-`none` value
 * becomes the blockable source set verbatim.
 *
 * State lives in Blob under `_internal/dnd.json` (system-reserved, AI-invisible
 * and AI-untouchable — accessed via `_internal.ts`, never the AI blob tools).
 * An expired window reads as "no DND" (the key may be left in place until the
 * next set/clear; `dnd_get` masks it as absent).
 */
import { type MakersContext, envString } from './_shared.ts'
import { deleteInternalKey, readInternalText, writeInternalText } from './_internal.ts'

/** Blob key holding the DND state. */
export const DND_BLOB_KEY = '_internal/dnd.json'

/**
 * A request source, or a member of the blockable set. Opaque `string` so custom
 * sources (e.g. `mail`) work at runtime — the effective set is resolved from
 * the `ALIVE_DND_SOURCES` env var, not hard-coded.
 */
export type DndSource = string

/** Default blockable source set when `ALIVE_DND_SOURCES` is unset / empty. */
export const DEFAULT_DND_SOURCES: readonly string[] = ['user', 'heartbeat', 'timer']

/**
 * The `ALIVE_DND_SOURCES` value that FULLY disables DND: if the comma-separated
 * list contains `none` anywhere (alone or mixed, e.g. `timer,none`, `none,mail`),
 * no `dnd_set` / `dnd_clear` / `dnd_get` tools are registered and no incoming
 * message is ever blocked. `none` is the highest-priority marker and wins over
 * every other source.
 */
export const DND_DISABLE_MARKER = 'none'

/** Env var naming the complete, comma-separated set of AI-blockable sources. */
export const ALIVE_DND_SOURCES_ENV = 'ALIVE_DND_SOURCES'

/** Parsed `ALIVE_DND_SOURCES` — the pure result of `parseDndSources`. */
export interface DndSourceConfig {
  /** When true, DND is fully disabled — no dnd_* tools, nothing blocked. */
  disabled: boolean
  /** The blockable source set (ordered, de-duplicated). Empty when disabled. */
  sources: readonly string[]
}

/**
 * Parse `ALIVE_DND_SOURCES` (comma-separated) into `{ disabled, sources }`:
 * - unset / empty / whitespace-only → default `['user','heartbeat','timer']`,
 *   DND enabled;
 * - contains `none` ANYWHERE (alone or mixed, e.g. `timer,none`, `none,mail`)
 *   → `{ disabled: true, sources: [] }` — none wins, all other sources ignored;
 * - otherwise → the given names, de-duplicated in order, DND enabled.
 *
 * Pure: takes the raw env string, so it is trivially unit-testable.
 */
export function parseDndSources(value: string | undefined): DndSourceConfig {
  if (typeof value !== 'string' || !value.trim()) {
    return { disabled: false, sources: [...DEFAULT_DND_SOURCES] }
  }
  const names = value.split(',').map((part) => part.trim()).filter(Boolean)
  if (names.includes(DND_DISABLE_MARKER)) {
    return { disabled: true, sources: [] }
  }
  return { disabled: false, sources: [...new Set(names)] }
}

/**
 * True when DND is fully disabled for this request (reads
 * `context.env.ALIVE_DND_SOURCES` — never `process.env`). `none` appearing
 * anywhere in the list disables it; see `parseDndSources`.
 */
export function dndDisabled(context: MakersContext): boolean {
  return parseDndSources(envString(context, ALIVE_DND_SOURCES_ENV)).disabled
}

/**
 * Resolve the COMPLETE set of sources the AI may choose to block, from
 * `context.env` (`ALIVE_DND_SOURCES`, comma-separated; reads only
 * `context.env`). Unset / empty → the default. Unknown / custom names (e.g.
 * `mail`) are kept as-is — they are valid blockable sources and only affect
 * whether the AI *can* pick them, not the request judgment (which always keys
 * on the body `source` field). When DND is disabled (`none`) this returns the
 * default so pure logic stays well-defined; callers gate on `dndDisabled`
 * before registering the tools.
 */
export function resolveDndSources(context: MakersContext): readonly string[] {
  return parseDndSources(envString(context, ALIVE_DND_SOURCES_ENV)).sources
}

/** Persisted DND state (`_internal/dnd.json`). */
export interface DndState {
  /** Epoch ms when the window ends. */
  expiresAt: number
  /** Blocked sources; empty means "nothing blocked" (still stores the window). */
  blocked: string[]
  /** Optional human/AI-readable reason. */
  reason?: string
}

/** Maximum DND window length (12h). A longer durationSeconds is clamped down. */
export const DND_MAX_SECONDS = 12 * 60 * 60

const DND_REASON_MAX = 200

/** Parse `_internal/dnd.json`; returns null when absent/malformed/expired. */
export async function readDndState(
  context: MakersContext,
  sources: readonly string[] = DEFAULT_DND_SOURCES,
): Promise<DndState | null> {
  try {
    const raw = await readInternalText(context, DND_BLOB_KEY)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    const expiresAt = typeof record.expiresAt === 'number' ? record.expiresAt : Number(record.expiresAt)
    if (!Number.isFinite(expiresAt)) return null
    if (Date.now() > expiresAt) return null
    const pool = sources.length > 0 ? sources : DEFAULT_DND_SOURCES
    const blocked = Array.isArray(record.blocked)
      ? record.blocked.filter((item): item is string => typeof item === 'string' && pool.includes(item))
      : []
    const reason = typeof record.reason === 'string' && record.reason.trim() ? record.reason.trim().slice(0, DND_REASON_MAX) : undefined
    return { expiresAt, blocked, ...(reason ? { reason } : {}) }
  } catch {
    return null
  }
}

/**
 * Normalize a `blocked` argument (an array of source names) against the given
 * source pool. Unknown names are dropped; empty / missing becomes the FULL
 * default pool, which is what "设置免打扰" without specifics means. Non-array
 * garbage also falls back to the full pool rather than silently blocking
 * nothing.
 */
export function normalizeBlocked(value: unknown, sources: readonly string[] = DEFAULT_DND_SOURCES): string[] {
  const pool = sources.length > 0 ? sources : DEFAULT_DND_SOURCES
  if (!Array.isArray(value)) return [...pool]
  const chosen = value.filter((item): item is string => typeof item === 'string' && pool.includes(item))
  return chosen.length > 0 ? [...new Set(chosen)] : [...pool]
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
  const blocked = normalizeBlocked(args.blocked, resolveDndSources(context))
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
  const state = await readDndState(context, resolveDndSources(context))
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
 * is consulted (plan B; message prefixes are never parsed). Any non-empty
 * string `source` is returned verbatim so custom sources (e.g. `mail`) can be
 * matched against the env-configured blockable set; absent / non-string / empty
 * defaults to `user`.
 *
 * This is the PURE body parser. `resolveRequestSource` uses it as-is — the
 * endpoint trusts the body `source` field directly (no shared-secret layer;
 * this is a self-hosted project where the anti-forgery token added little).
 */
export function sourceFromBody(body: unknown): DndSource {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const source = (body as Record<string, unknown>).source
    if (typeof source === 'string' && source.trim()) return source.trim()
  }
  return 'user'
}

/**
 * Endpoint-facing source resolution: body `source` decides directly. A non-empty
 * body `source` is trusted verbatim; absent / non-string / empty defaults to
 * `user`. No header/secret check — the DND judgment keys ONLY on the body field
 * (S-1 source-token layer was removed for this self-hosted project;
 * MCP_AUTH_TOKEN / ALIVE_AUTH_TOKEN still guard the endpoints).
 */
export function resolveRequestSource(_context: MakersContext, body: unknown): DndSource {
  return sourceFromBody(body)
}

/** True when the given source is currently blocked by an active DND window. */
export async function isSourceBlocked(context: MakersContext, source: DndSource): Promise<boolean> {
  const state = await readDndState(context, resolveDndSources(context))
  if (!state) return false
  return state.blocked.includes(source)
}
