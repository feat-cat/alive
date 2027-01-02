/**
 * Blob-backed persistence for alive.
 *
 * Everything persistent lives in one strong-consistency Blob namespace
 * (`getStore({ name: BLOB_STORE_NAME, consistency: 'strong' })`, IRON RULE).
 * Sandbox /tmp is NOT persistent, so workspace mirrors and memory files always
 * live here and are written through synchronously.
 *
 * The `@edgeone/pages-blob` SDK is imported lazily at first use so local tests
 * can inject a mock store via `injectBlobStoreForTesting`.
 */
import {
  BLOB_STORE_NAME,
  MAX_IMAGE_BYTES,
  safeSegment,
  type DeliverFile,
  type MakersContext,
} from './_shared.ts'
import { applyPatch, type PatchFs } from './_apply-patch.ts'

export interface BlobStore {
  get(key: string, options?: { type?: 'text' | 'json'; consistency?: 'strong' | 'eventual' }): Promise<unknown>
  set(key: string, value: string | ArrayBuffer | Blob | ReadableStream, options?: { onlyIfNew?: boolean }): Promise<void>
  setJSON(key: string, value: unknown, options?: { onlyIfNew?: boolean }): Promise<void>
  delete(key: string): Promise<void>
  list(options?: { prefix?: string; consistency?: 'strong' | 'eventual' }): Promise<{ blobs: Array<{ key: string; etag: string }>; cursor?: string }>
}

declare module '@edgeone/pages-blob' {
  export function getStore(options: { name: string; consistency: 'strong' | 'eventual' }): BlobStore
}

let cachedStore: BlobStore | null = null
let injectedStore: BlobStore | null = null

/** Test seam: replace the Blob store with an in-memory fake. */
export function injectBlobStoreForTesting(store: BlobStore | null): void {
  injectedStore = store
  cachedStore = null
}

/** Lazily create (once per instance) a strong-consistency store. */
export async function getBlobStore(): Promise<BlobStore> {
  if (injectedStore) return injectedStore
  if (cachedStore) return cachedStore
  try {
    const mod = (await import('@edgeone/pages-blob')) as { getStore: (opts: { name: string; consistency: 'strong' | 'eventual' }) => BlobStore }
    cachedStore = mod.getStore({ name: BLOB_STORE_NAME, consistency: 'strong' })
    return cachedStore
  } catch (error) {
    throw new Error(
      `Blob store unavailable: ${error instanceof Error ? error.message : String(error)}. ` +
        'Ensure @edgeone/pages-blob is installed and running inside Makers Functions.',
    )
  }
}

/**
 * Normalize an arbitrary blob key into a safe relative key.
 * Returns null when the key escapes (absolute path, `..`, empty segment).
 */
export function normalizeBlobKey(value: string): string | null {
  const raw = value.trim().replaceAll('\\', '/')
  if (!raw || raw.startsWith('/') || raw.includes('\0')) return null
  const parts = raw.split('/').filter((part) => part.length > 0)
  if (parts.length === 0 || parts.some((part) => part === '.' || part === '..')) return null
  return parts.join('/')
}

/**
 * Reserved system-internal blob prefix. Keys under `_internal/` are runtime
 * system state: the AI's generic blob tools must NEVER read/write/delete them.
 * `scopedBlobKey` throws for such keys by default so every AI-facing blob tool
 * degrades to an `isError` result without touching the store. System code
 * (dnd, chat's source gate, turn-active/queue) accesses `_internal/` via the
 * dedicated helpers in `_internal.ts` instead, which bypass this check.
 */
export const INTERNAL_KEY_PREFIX = '_internal/'

/** True when a normalized blob key lives in the AI-inaccessible system zone. */
export function isInternalBlobKey(key: string): boolean {
  return key.startsWith(INTERNAL_KEY_PREFIX)
}

/** Scope a blob key to a conversation, except agent-global memory keys. */
export function scopedBlobKey(conversationId: string, key: string): string {
  const normalized = normalizeBlobKey(key)
  if (!normalized) throw new Error(`Invalid blob key: '${key}'.`)
  if (isInternalBlobKey(normalized)) throw new Error(`No permission to access key: '${key}'.`)
  if (normalized.startsWith('memory/')) return normalized
  return `projects/${safeSegment(conversationId)}/${normalized}`
}

export async function readBlobText(context: MakersContext, conversationId: string, key: string): Promise<string | null> {
  const store = await getBlobStore()
  const value = await store.get(scopedBlobKey(conversationId, key))
  return typeof value === 'string' ? value : null
}

export async function writeBlobText(context: MakersContext, conversationId: string, key: string, content: string): Promise<void> {
  const store = await getBlobStore()
  await store.set(scopedBlobKey(conversationId, key), content)
}

/**
 * Write raw bytes (binary-safe) to a conversation-scoped blob key. Unlike
 * `writeBlobText`, the payload is stored as bytes so binary files (zip, pdf,
 * images, etc.) survive intact — a later `blob_to_sandbox` can re-emit them
 * byte-for-byte rather than through a lossy UTF-8 decode.
 */
export async function writeBlobBytes(context: MakersContext, conversationId: string, key: string, bytes: Uint8Array): Promise<void> {
  const store = await getBlobStore()
  // Hand the store the underlying ArrayBuffer (the SDK accepts ArrayBuffer; a
  // typed-array view is not part of its `set` union). A fresh copy guarantees
  // the buffer holds exactly the payload bytes regardless of the view's offset.
  const buffer = new Uint8Array(bytes).buffer as ArrayBuffer
  await store.set(scopedBlobKey(conversationId, key), buffer)
}

/** Result of decoding a `data:<mime>;base64,...` URL. */
export interface DecodedDataUrl {
  mime: string
  bytes: Uint8Array
}

/**
 * Decode a `data:` URL into its MIME type + raw bytes. Returns null for any
 * URL that is not a local base64 data URL (remote http(s) links are rejected —
 * SSRF / cost transfer), has no comma separator, or whose base64 payload cannot
 * be decoded. Runs in the EdgeOne Workers runtime via `atob`.
 */
export function decodeDataUrl(dataUrl: string): DecodedDataUrl | null {
  const comma = dataUrl.indexOf(',')
  if (comma < 0) return null
  const header = dataUrl.slice(0, comma)
  if (!header.startsWith('data:') || !/;base64$/i.test(header)) return null
  const mime = header.slice(5).replace(/;base64$/i, '').trim() || 'application/octet-stream'
  const b64 = dataUrl.slice(comma + 1)
  try {
    const binary = atob(b64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    return { mime, bytes }
  } catch {
    return null
  }
}

export async function deleteBlobKey(context: MakersContext, conversationId: string, key: string): Promise<void> {
  const store = await getBlobStore()
  await store.delete(scopedBlobKey(conversationId, key))
}

export async function listBlobKeys(context: MakersContext, conversationId: string, prefix: string): Promise<string[]> {
  const store = await getBlobStore()
  // System-reserved zone: never list `_internal/` keys, even when the caller
  // asks for them (or asks for everything — a bare list must not surface them).
  const normalizedPrefix = prefix ? (normalizeBlobKey(prefix) ?? '') : ''
  if (normalizedPrefix.startsWith(INTERNAL_KEY_PREFIX)) return []
  const scopedPrefix = normalizedPrefix ? scopedBlobKey(conversationId, normalizedPrefix) : `projects/${safeSegment(conversationId)}/`
  const { blobs } = await store.list({ prefix: scopedPrefix })
  return blobs
    .map((blob) => blob.key)
    .filter((key) => !isInternalBlobKey(key))
}

/* ------------------------------------------------------------------ */
/* Media read helpers (blob_read / workspace_read `asMedia`)          */
/* ------------------------------------------------------------------ */

/** Max characters returned by a text blob_read (existing behaviour). */
const BLOB_TEXT_READ_LIMIT = 8_000

/** Tool result carrying an OpenAI multimodal content array (`LlmContentPart[]`). */
export interface MediaToolResult {
  content: string
  media?: { type: 'image_url'; image_url: { url: string } }[]
  isError?: boolean
}

/** Content-type → base64 MIME prefix for images supported by the gateway. */
const IMAGE_MIME_RE = /^image\/(png|jpe?g|gif|webp)(?:[;\s]|$)/i

/** Blob key extension → MIME type (for keys without a stored contentType). */
const IMAGE_EXTENSION_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
}

/**
 * True when a MIME type is an image the model can see (4 types). Used when a
 * blob key carries a stored contentType header; the key-extension helper below
 * is the primary signal for plain string reads.
 */
export function isImageMimeType(mime: string | undefined): boolean {
  return typeof mime === 'string' && IMAGE_MIME_RE.test(mime.trim())
}

/** True when a blob key's extension looks like an image (e.g. `a/b.png`). */
export function imageMimeFromKey(key: string): string | null {
  const last = key.trim().toLowerCase().split(/[\\/]/).pop() ?? ''
  const dot = last.lastIndexOf('.')
  if (dot < 0) return null
  return IMAGE_EXTENSION_MIME[last.slice(dot + 1)] ?? null
}

/** Clamp a base64 `data:` URL by its decoded byte length; returns null when too big. */
export function clampDataUrlToMaxBytes(url: string, maxBytes: number): string | null {
  const comma = url.indexOf(',')
  if (comma < 0) return null
  const b64 = url.slice(comma + 1)
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0
  const bytes = Math.max(0, Math.floor((b64.length * 3) / 4) - padding)
  return bytes <= maxBytes ? url : null
}

/**
 * Decode a raw Blob value (string / Uint8Array / ArrayBuffer) into its UTF-8
 * text. Mirrors `textFromSandboxRead` so every read path shares one rule.
 */
function textFromBlobValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (value instanceof Uint8Array) return new TextDecoder().decode(value)
  if (value instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(value))
  return String(value ?? '')
}

/* ------------------------------------------------------------------ */
/* Tools (registered in _tools.ts)                                    */
/* ------------------------------------------------------------------ */

/**
 * Read a persisted Blob key. Default (no `asMedia`): text, clamped to 8000
 * chars — existing callers are untouched. With `asMedia: true` an image key
 * (by extension: png/jpg/jpeg/gif/webp, plus svg) is returned as an OpenAI
 * multimodal content array (`media`), base64-embedded, clamped to
 * MAX_IMAGE_BYTES; a non-image key falls back to the plain text behaviour.
 * Any failure stays an `{ isError: true }` result — never a throw.
 */
export async function blobReadTool(
  context: MakersContext,
  conversationId: string,
  args: Record<string, unknown>,
): Promise<MediaToolResult> {
  try {
    const key = typeof args.key === 'string' ? args.key : ''
    if (!key) return { content: 'blob_read requires "key".', isError: true }
    const asMedia = args.asMedia === true
    const store = await getBlobStore()
    const value = await store.get(scopedBlobKey(conversationId, key))
    if (value === null || value === undefined) return { content: `Blob key '${key}' not found.`, isError: true }
    // `asMedia` + image → return the media array (or a text fallback when the
    // payload cannot be decoded as an image or exceeds MAX_IMAGE_BYTES).
    if (asMedia) {
      // SVG keys are intentionally handled outside IMAGE_EXTENSION_MIME: the
      // generic image helpers (`isImageMimeType` / `imageMimeFromKey`) gate
      // "can the model see this" for the gateway, and not every vision model
      // accepts SVG. blob_read alone opts in to shipping the SVG's base64 as an
      // image_url so SVG-rendering ends receive the actual graphic.
      // SVG is recognised ONLY by the key's `.svg` extension (trimmed).
      const svg = /\.svg$/i.test(key.trim())
      const mime = svg ? 'image/svg+xml' : imageMimeFromKey(key)
      if (mime !== null && (typeof value === 'string' || value instanceof Uint8Array || value instanceof ArrayBuffer)) {
        const bytes = typeof value === 'string'
          ? new TextEncoder().encode(value)
          : value instanceof Uint8Array
            ? value
            : new Uint8Array(value)
        const base64 = bytesToBase64(bytes)
        const url = clampDataUrlToMaxBytes(`data:${mime};base64,${base64}`, MAX_IMAGE_BYTES)
        if (url !== null) return { content: '', media: [{ type: 'image_url', image_url: { url } }] }
        // Oversized image (≤4MB rule): never ship the base64; degrade to a hint.
        return { content: `Blob key '${key}' is an image over ${Math.floor(MAX_IMAGE_BYTES / 1024 / 1024)}MB — read it to the sandbox instead.`, isError: true }
      }
      // Non-image or non-decodable → text fallback (the `media` field is absent).
    }
    const text = textFromBlobValue(value)
    return { content: text.slice(0, BLOB_TEXT_READ_LIMIT) }
  } catch (error) {
    return { content: error instanceof Error ? error.message : String(error), isError: true }
  }
}

/** ArrayBuffer/Uint8Array → base64 string (runs in the EdgeOne Workers runtime). */
export function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(binary)
}

export async function blobWriteTool(context: MakersContext, conversationId: string, args: Record<string, unknown>): Promise<{ content: string; isError?: boolean }> {
  try {
    const key = typeof args.key === 'string' ? args.key : ''
    const content = typeof args.content === 'string' ? args.content : ''
    if (!key) return { content: 'blob_write requires "key".', isError: true }
    await writeBlobText(context, conversationId, key, content)
    return { content: `Wrote ${key} (${new TextEncoder().encode(content).byteLength} bytes).` }
  } catch (error) {
    return { content: error instanceof Error ? error.message : String(error), isError: true }
  }
}

/** blob_edit: apply a single-file apply_patch envelope against a blob key. */
export async function blobEditTool(context: MakersContext, conversationId: string, args: Record<string, unknown>): Promise<{ content: string; isError?: boolean }> {
  try {
    const key = typeof args.key === 'string' ? args.key : ''
    const input = typeof args.input === 'string' ? args.input : ''
    if (!key) return { content: 'blob_edit requires "key".', isError: true }
    if (!input) return { content: 'blob_edit requires "input" patch text.', isError: true }

    const scoped = scopedBlobKey(conversationId, key)
    const store = await getBlobStore()
    const existing = (await store.get(scoped)) as string | null
    if (existing === null) return { content: `Blob key '${key}' not found.`, isError: true }

    const touched = new Set<string>()
    const fs: PatchFs = {
      read: async () => existing,
      write: async (_path, content) => {
        await store.set(scoped, content)
      },
      delete: async () => {
        await store.delete(scoped)
      },
      exists: async () => true,
      makeDir: async () => undefined,
    }
    const result = await applyPatch(input, fs)
    for (const bucket of ['added', 'modified', 'deleted', 'moved'] as const) {
      for (const path of result.summary[bucket]) touched.add(path)
    }
    if (touched.size > 1) {
      throw new Error('blob_edit supports exactly one file per patch; split the patch per blob key.')
    }
    return { content: result.text }
  } catch (error) {
    return { content: error instanceof Error ? error.message : String(error), isError: true }
  }
}

export async function blobListTool(context: MakersContext, conversationId: string, args: Record<string, unknown>): Promise<{ content: string; isError?: boolean }> {
  try {
    const prefix = typeof args.prefix === 'string' ? args.prefix : ''
    const keys = await listBlobKeys(context, conversationId, prefix)
    return { content: keys.length === 0 ? 'No blobs found.' : keys.join('\n') }
  } catch (error) {
    return { content: error instanceof Error ? error.message : String(error), isError: true }
  }
}

export async function blobDeleteTool(context: MakersContext, conversationId: string, args: Record<string, unknown>): Promise<{ content: string; isError?: boolean }> {
  try {
    const key = typeof args.key === 'string' ? args.key : ''
    if (!key) return { content: 'blob_delete requires "key".', isError: true }
    await deleteBlobKey(context, conversationId, key)
    return { content: `Deleted ${key}.` }
  } catch (error) {
    return { content: error instanceof Error ? error.message : String(error), isError: true }
  }
}

/** Copy a blob key into the sandbox at `<root>/<sandbox_path>`. */
export async function blobToSandboxTool(context: MakersContext, conversationId: string, root: string, args: Record<string, unknown>): Promise<{ content: string; isError?: boolean }> {
  try {
    const key = typeof args.key === 'string' ? args.key : ''
    const sandboxPath = typeof args.sandbox_path === 'string' && args.sandbox_path.trim()
      ? args.sandbox_path.trim()
      : key
    if (!key) return { content: 'blob_to_sandbox requires "key".', isError: true }
    const store = await getBlobStore()
    const value = await store.get(scopedBlobKey(conversationId, key))
    if (value === null || value === undefined) return { content: `Blob key '${key}' not found.`, isError: true }
    // Binary blobs (user uploads stored as raw bytes) are decoded to UTF-8 text
    // for the sandbox write — textual files (md/csv/code/log) survive intact and
    // remain analyzable with workspace tools; opaque binaries come through as
    // whatever UTF-8 decoding yields.
    const text = textFromBlobValue(value)
    const normalized = normalizeBlobKey(sandboxPath)
    if (!normalized) return { content: `Invalid sandbox path '${sandboxPath}'.`, isError: true }
    const parent = normalized.split('/').slice(0, -1).join('/')
    if (parent) await context.sandbox?.files.makeDir(`${root}/${parent}`)
    await context.sandbox?.files.write(`${root}/${normalized}`, text)
    return { content: `Copied blob '${key}' -> sandbox ${normalized}.` }
  } catch (error) {
    return { content: error instanceof Error ? error.message : String(error), isError: true }
  }
}

/** Copy a sandbox file into Blob at `<conversation scope>/<key>`. */
export async function blobFromSandboxTool(context: MakersContext, conversationId: string, root: string, args: Record<string, unknown>): Promise<{ content: string; isError?: boolean }> {
  try {
    const key = typeof args.key === 'string' ? args.key : ''
    const sandboxPath = typeof args.sandbox_path === 'string' && args.sandbox_path.trim()
      ? args.sandbox_path.trim()
      : key
    if (!key) return { content: 'blob_from_sandbox requires "key".', isError: true }
    const normalized = normalizeBlobKey(sandboxPath)
    if (!normalized) return { content: `Invalid sandbox path '${sandboxPath}'.`, isError: true }
    const raw = await context.sandbox?.files.read(`${root}/${normalized}`)
    const content = textFromSandboxRead(raw)
    await writeBlobText(context, conversationId, key, content)
    return { content: `Copied sandbox ${normalized} -> blob '${key}'.` }
  } catch (error) {
    return { content: error instanceof Error ? error.message : String(error), isError: true }
  }
}

export function textFromSandboxRead(value: unknown): string {
  if (typeof value === 'string') return value
  if (value instanceof Uint8Array) return new TextDecoder().decode(value)
  if (value instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(value))
  if (value && typeof value === 'object' && 'content' in value && typeof (value as { content?: unknown }).content === 'string') {
    return (value as { content: string }).content
  }
  return String(value ?? '')
}

/* ------------------------------------------------------------------ */
/* send_file_to_user (deliver a blob file to the user)                */
/* ------------------------------------------------------------------ */

/**
 * Default MIME for a blob key whose extension maps to nothing known. Matches
 * the generic upload fallback so a binary key without a recognizable type is
 * served as an opaque octet-stream rather than guessed wrong.
 */
const UNKNOWN_FILE_MIME = 'application/octet-stream'

/** True when a blob key must never be delivered to the user (privacy). */
function isUndeliverableKey(key: string): boolean {
  return key.startsWith('memory/') || key.startsWith(INTERNAL_KEY_PREFIX)
}

/** Basename of a blob key (last path segment), or a safe fallback. */
export function fileNameFromKey(key: string): string {
  const base = key.trim().split(/[\\/]/).pop() ?? ''
  return base.length > 0 ? base : 'file'
}

/**
 * Derive a download MIME for a blob key: image keys (png/jpg/jpeg/gif/webp) map
 * to their image MIME so the browser can inline-display them; everything else
 * degrades to `application/octet-stream` (the browser downloads it).
 */
export function downloadMimeFromKey(key: string): string {
  return imageMimeFromKey(key) ?? UNKNOWN_FILE_MIME
}

/**
 * Read a blob key's raw bytes + decoded size. Returns null when the key is
 * missing. Used by `send_file_to_user` (to size a deliver) and the /file
 * endpoint (to serve the bytes). Never throws for a missing key.
 */
export async function readBlobBytes(
  context: MakersContext,
  conversationId: string,
  key: string,
): Promise<{ bytes: Uint8Array; size: number } | null> {
  const store = await getBlobStore()
  const value = await store.get(scopedBlobKey(conversationId, key))
  if (value === null || value === undefined) return null
  let bytes: Uint8Array
  if (value instanceof Uint8Array) bytes = value
  else if (value instanceof ArrayBuffer) bytes = new Uint8Array(value)
  else if (typeof value === 'string') bytes = new TextEncoder().encode(value)
  else return null
  return { bytes, size: bytes.byteLength }
}

/**
 * Prepare a `send_file_to_user` deliver payload from a blob key. Validates the
 * key (safe + not memory/ + not _internal/), confirms the blob exists, and
 * derives the name/mime/size the /chat response will surface. Returns an
 * `{ isError }`-shaped result on any problem so the tool never throws.
 */
export async function sendFileToUserTool(
  context: MakersContext,
  conversationId: string,
  args: Record<string, unknown>,
): Promise<{ content: string; isError?: boolean; deliverFile?: DeliverFile }> {
  const key = typeof args.key === 'string' ? args.key.trim() : ''
  if (!key) return { content: 'send_file_to_user requires "key".', isError: true }
  const normalized = normalizeBlobKey(key)
  if (!normalized) return { content: `Invalid blob key: '${key}'.`, isError: true }
  if (isUndeliverableKey(normalized)) {
    return { content: `No permission to deliver key '${key}' to the user.`, isError: true }
  }
  const read = await readBlobBytes(context, conversationId, normalized)
  if (read === null) return { content: `Blob key '${key}' not found.`, isError: true }
  const description = typeof args.description === 'string' ? args.description.trim() : ''
  return {
    content: `已准备发送文件「${fileNameFromKey(normalized)}」给用户。`,
    deliverFile: {
      key: normalized,
      name: fileNameFromKey(normalized),
      mime: downloadMimeFromKey(normalized),
      size: read.size,
      ...(description ? { description } : {}),
    },
  }
}
