/**
 * GET /file — download a blob file the agent chose to deliver to the user.
 *
 * The frontend gets a `/file?key=…` URL from a `file` SSE event (streaming
 * /chat) or a `files` JSON field (heartbeat / ?stream=false) after the agent
 * called `send_file_to_user`. This endpoint serves the actual bytes.
 *
 * Security (privacy): only conversation-scoped blob keys are servable. Keys
 * under `memory/` (the agent's long-term memory / diary) and `_internal/` (the
 * system-reserved zone) are ALWAYS rejected — neither the user nor a compromised
 * agent may exfiltrate private state through this endpoint. This is the same
 * check the `send_file_to_user` tool applies, enforced again server-side.
 *
 * Behaviour:
 *   - `requireAuth` (ALIVE_AUTH_TOKEN exact Bearer) like every endpoint.
 *   - `?key=` must be a valid, non-privacy blob key (else 400).
 *   - Missing blob → 404. Found → bytes with the key-derived MIME and a
 *     `Content-Disposition` (inline for images so the browser displays them,
 *     attachment otherwise so the browser downloads them).
 *
 * The conversation used to scope the key resolves like /chat (/history etc.):
 * request headers / body / conversation_id, falling back to SELF_ID.
 */
import {
  SELF_ID,
  asMakersContext,
  errorResponse,
  requireAuth,
  resolveConversationId,
  type MakersContext,
} from './_shared.ts'
import {
  downloadMimeFromKey,
  fileNameFromKey,
  isInternalBlobKey,
  normalizeBlobKey,
  readBlobBytes,
} from './_blob-tools.ts'

export async function onRequest(context: any): Promise<Response> {
  const ctx = asMakersContext(context)
  const denied = requireAuth(ctx)
  if (denied) return denied
  try {
    const key = queryParam(ctx, 'key').trim()
    if (!key) return jsonError(400, 'key is required')
    const normalized = normalizeBlobKey(key)
    if (!normalized || isUndeliverableKey(normalized)) {
      return jsonError(400, 'no permission to access this file')
    }
    const conversationId = resolveConversationId(ctx, SELF_ID)
    const read = await readBlobBytes(ctx, conversationId, normalized)
    if (read === null) return jsonError(404, 'file not found')
    const mime = downloadMimeFromKey(normalized)
    // The basename can legally contain characters that are dangerous in a header
    // value (`"`, CR, LF, control chars) when an AI crafts a blob key. Sanitize
    // the filename so Content-Disposition can never inject/smuggle a header.
    const name = sanitizeDispositionName(fileNameFromKey(normalized))
    const inline = mime.startsWith('image/')
    const disposition = inline
      ? `inline; filename="${name}"`
      : `attachment; filename="${name}"`
    // A fresh copy backed by a dedicated ArrayBuffer is a valid BlobPart (a
    // SharedArrayBuffer-backed view would be rejected). The copy is exact.
    const buffer = new Uint8Array(read.bytes).buffer as ArrayBuffer
    const body = new Blob([buffer], { type: mime })
    return new Response(body, {
      status: 200,
      headers: {
        // Text blobs get an explicit UTF-8 charset so the browser decodes them
        // correctly (the SSE/JSON endpoints already set charset on their side).
        'Content-Type': mime.startsWith('text/') ? `${mime}; charset=utf-8` : mime,
        'Content-Disposition': disposition,
        'Content-Length': String(read.size),
        'cache-control': 'no-store',
        'access-control-allow-origin': '*',
      },
    })
  } catch (error) {
    return errorResponse(error)
  }
}

/** True when a blob key must never be served to the user (privacy). */
function isUndeliverableKey(key: string): boolean {
  return key.startsWith('memory/') || isInternalBlobKey(key)
}

/**
 * Strip characters that are dangerous inside a quoted `Content-Disposition`
 * `filename=` value (P2-2). The filename comes from the blob key's basename,
 * which the AI may craft to include `"`, `\r`, `\n` or other control characters
 * (a `"` would break out of the quoted string; a CR/LF could inject extra
 * headers). Replacing them with `_` (and removing control chars) keeps the
 * download name readable while guaranteeing a single, safe header value.
 */
function sanitizeDispositionName(name: string): string {
  // Strip C0/C1 control chars, then neutralise any remaining `"` or backslash so
  // the value stays inside the quoted token (the backslash would otherwise act as
  // an escape and could smuggle a quote through).
  const cleaned = name.replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
  return cleaned.replace(/["\\]/g, '_')
}

/** A small JSON error response with CORS (mirrors _shared.jsonError). */
function jsonError(status: number, message: string): Response {
  return Response.json({ ok: false, error: message }, {
    status,
    headers: { 'cache-control': 'no-store', 'access-control-allow-origin': '*' },
  })
}

/** Read a query parameter out of `request.url` (GET endpoints have no body). */
function queryParam(context: MakersContext, key: string): string {
  const url = context.request?.url
  if (!url) return ''
  const index = url.indexOf('?')
  if (index < 0) return ''
  for (const pair of url.slice(index + 1).split('&')) {
    const eq = pair.indexOf('=')
    if (eq < 0) continue
    const name = pair.slice(0, eq).trim()
    if (name !== key) continue
    const value = pair.slice(eq + 1).trim()
    try {
      return decodeURIComponent(value.replace(/\+/g, ' '))
    } catch {
      return value
    }
  }
  return ''
}
