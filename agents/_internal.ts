/**
 * System-internal Blob zone (`_internal/`).
 *
 * Keys under `_internal/` are RUNTIME system state — AI-invisible and
 * AI-untouchable. The generic blob tools (`blob_read` / `blob_write` /
 * `blob_edit` / `blob_delete` / `blob_to_sandbox` / `blob_from_sandbox`) reject
 * them via `scopedBlobKey` (which throws for `_internal/`), and `blob_list`
 * never surfaces them. Only code in this module (and the few system callers it
 * serves: dnd tools, chat's source gate, the turn-active / queue machinery)
 * may read/write/delete these keys, and it does so through the helpers below —
 * never through `scopedBlobKey`.
 *
 * `_internal/` keys are GLOBAL (like `memory/`): they are never scoped under
 * `projects/<conversation>/`, so system state is shared across every
 * conversation of the agent.
 */
import { type MakersContext } from './_shared.ts'
import { getBlobStore, INTERNAL_KEY_PREFIX, isInternalBlobKey } from './_blob-tools.ts'

/** Reserved system-internal Blob prefix (single source of truth in _blob-tools). */
export const INTERNAL_PREFIX = INTERNAL_KEY_PREFIX

/** True when a raw blob key belongs to the system-internal zone. */
export function isInternalKey(key: string): boolean {
  return isInternalBlobKey(key)
}

/**
 * Read a system-internal blob key as text (strong consistency). Returns null
 * when absent. Bypasses the AI tool layer (`scopedBlobKey`) on purpose — the
 * caller is system code, so `_internal/` is the ONLY legal prefix here.
 */
export async function readInternalText(context: MakersContext, key: string): Promise<string | null> {
  if (!isInternalKey(key)) return null
  const store = await getBlobStore()
  const value = await store.get(key)
  return typeof value === 'string' ? value : null
}

/** Write (create-or-replace) a system-internal blob key as text. */
export async function writeInternalText(context: MakersContext, key: string, content: string): Promise<void> {
  if (!isInternalKey(key)) return
  const store = await getBlobStore()
  await store.set(key, content)
}

/** Delete a system-internal blob key (idempotent). */
export async function deleteInternalKey(context: MakersContext, key: string): Promise<void> {
  if (!isInternalKey(key)) return
  const store = await getBlobStore()
  await store.delete(key)
}
