/**
 * AnySearch web search + EdgeOne-native web fetch/download executors, ported
 * from easyclaw core/tools/web-search.ts.
 *
 * web_search calls the AnySearch anonymous API (`/v1/search`) — no API key
 * needed; web_fetch fetches the page directly with EdgeOne's runtime fetch and
 * strips tags locally; web_download saves a file into Blob.
 *
 * Unlike the original they never touch the filesystem or process.env. Failures
 * never throw: they come back as `{ isError: true }` tool results.
 */
import { type MakersContext } from './_shared.ts'
import { getBlobStore, normalizeBlobKey, scopedBlobKey } from './_blob-tools.ts'

export type ToolResult = { content: string; isError?: boolean }

const ANYSEARCH_SEARCH_URL = 'https://api.anysearch.com/v1/search'
const REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_MAX_RESULTS = 5
const MAX_RESULTS_LIMIT = 20
const ERROR_BODY_SNIPPET_CHARS = 300
const MIN_URLS = 1
const MAX_URLS = 5
const DEFAULT_MAX_CHARS = 3000
const MAX_CHARS_LIMIT = 8000

/** Max response body bytes read by web_fetch (1MB, truncated — not an error). */
const WEB_FETCH_BODY_LIMIT = 1024 * 1024
/** Max downloaded file bytes stored by web_download (25MB — an error beyond). */
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024
/** Browser-ish headers so plain pages don't treat the agent as a bot. */
const WEB_FETCH_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (compatible; alive-agent/1.0; +https://example.invalid/bot) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
}

const SEARCH_DEPTHS = ['basic', 'advanced'] as const
const SEARCH_TOPICS = ['general', 'news'] as const
const TIME_RANGES = ['day', 'week', 'month', 'year'] as const

/* ------------------------------------------------------------------ */
/* Lightweight retry for transient AnySearch failures (429 / 5xx / net) */
/* ------------------------------------------------------------------ */

/** Maximum retries for a single AnySearch request (one attempt + up to 2 retries). */
export const WEB_RETRY_MAX = 2

/** Fixed backoff schedule (ms) between retries, indexed by the retry ordinal. */
export const WEB_RETRY_BACKOFF_MS = [500, 1000] as const

/** Test seam: replace the active backoff (e.g. `[0, 0]`) so the suite never sleeps. */
let activeWebBackoff: readonly number[] = WEB_RETRY_BACKOFF_MS

export function setWebRetryForTesting(backoffMs: readonly number[] | null): void {
  activeWebBackoff = backoffMs ?? WEB_RETRY_BACKOFF_MS
}

/** True when an HTTP status is worth retrying (transient). 400/401/403 never retry. */
function isRetryableWebStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504
}

/** True when a network-layer fetch error (TypeError) is worth retrying. */
function isRetryableNetworkError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return false
  return error instanceof TypeError
}

async function waitForWebRetry(ms: number): Promise<void> {
  if (ms <= 0) return
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * Run a single fetch attempt with a per-attempt wall-clock timeout, retrying
 * transient failures (429/5xx/network TypeError) up to `WEB_RETRY_MAX` times
 * with the configured backoff. Non-retryable statuses (400/401/403/…) return
 * immediately. On retryable exhaustion the last thrown error is rethrown.
 *
 * M-4: an optional external `signal` is merged into the per-attempt controller,
 * so a caller abort (e.g. the chat turn timeout) stops the request even while
 * the internal `REQUEST_TIMEOUT_MS` still has time left — the earlier of the
 * two signals always wins.
 */
async function webFetch(url: string, init: RequestInit, externalSignal?: AbortSignal): Promise<Response> {
  let lastError: unknown = null
  for (let attemptIndex = 0; ; attemptIndex += 1) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    const onExternalAbort = () => controller.abort()
    if (externalSignal?.aborted) controller.abort()
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true })
    try {
      const response = await fetch(url, { ...init, signal: controller.signal })
      if (response.ok || !isRetryableWebStatus(response.status) || attemptIndex >= WEB_RETRY_MAX) {
        return response
      }
      lastError = new Error(`AnySearch HTTP ${response.status}`)
    } catch (error) {
      // A per-attempt timeout aborts with an AbortError — surface it immediately
      // (not retried); a genuine network TypeError is retried.
      if (error instanceof Error && error.name === 'AbortError') throw error
      if (!isRetryableNetworkError(error) || attemptIndex >= WEB_RETRY_MAX) throw error
      lastError = error
    } finally {
      clearTimeout(timer)
      externalSignal?.removeEventListener('abort', onExternalAbort)
    }
    const delay = activeWebBackoff[attemptIndex] ?? activeWebBackoff[activeWebBackoff.length - 1] ?? 0
    await waitForWebRetry(delay)
  }
}

/**
 * Private / loopback / metadata hostnames that must never be reached by an
 * outbound fetch (SSRF guard). A URL whose host resolves to any of these is
 * rejected before any request is made.
 */
const PRIVATE_HOSTNAMES = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata.googleapis.com',
  '169.254.169.254',
  '0.0.0.0',
])

/**
 * True when `url` targets a private / loopback / link-local / metadata network.
 * Resolves the host to an IP literal and checks every range a public-only fetch
 * must never hit. Invalid URLs return true (they can never be fetched safely).
 */
export function isPrivateUrl(url: string): boolean {
  let host: string
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '')
  } catch {
    return true
  }
  // Exact known-bad hostnames.
  if (PRIVATE_HOSTNAMES.has(host)) return true
  // IPv6 loopback / unspecified.
  if (host === '::1' || host === '::' || host === '0:0:0:0:0:0:0:1') return true
  // IPv6 link-local (fe80::/10).
  if (/^fe80:/i.test(host)) return true
  // IPv6 unique-local (fc00::/7).
  if (/^f[cd][0-9a-f]{2}:/i.test(host)) return true
  // Numeric IPv4 ranges (127/8 loopback, 10/8, 172.16/12, 192.168/16,
  // 169.254/16 link-local, 0/8).
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (v4) {
    const a = Number(v4[1])
    const b = Number(v4[2])
    if (a === 127 || a === 10 || a === 0) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 169 && b === 254) return true
  }
  // Hostnames are otherwise treated as public (DNS could point anywhere, but a
  // remote resolver will re-check on connect; blocking unknown names outright
  // would break legitimate public hosts).
  return false
}

/** AnySearch `/v1/search` response shape: `{ data: { results, metadata } }`. */
interface AnySearchResponse {
  data?: {
    results?: Array<{
      title?: string
      url?: string
      snippet?: string
      content?: string
    }>
    metadata?: { total_results?: number }
  }
}

function stringListOrError(value: unknown, argName: string): { ok: true; list: string[] | undefined } | { ok: false; message: string } {
  if (value === undefined) return { ok: true, list: undefined }
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    return { ok: false, message: `Tool "web_search" requires "${argName}" to be an array of strings.` }
  }
  return { ok: true, list: value as string[] }
}

function enumOrError<T extends readonly string[]>(
  value: unknown,
  argName: string,
  allowed: T,
): { ok: true; value: string | undefined } | { ok: false; message: string } {
  if (value === undefined || value === '') return { ok: true, value: undefined }
  if (typeof value !== 'string' || !allowed.includes(value)) {
    return { ok: false, message: `Tool "web_search" requires "${argName}" to be one of ${allowed.join(', ')}.` }
  }
  return { ok: true, value }
}

function snippet(text: string): string {
  const trimmed = text.trim()
  return trimmed.length > ERROR_BODY_SNIPPET_CHARS ? `${trimmed.slice(0, ERROR_BODY_SNIPPET_CHARS)}…` : trimmed
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim()
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}…` : trimmed
}

function formatSearchResults(query: string, payload: AnySearchResponse): string {
  const results = (payload.data?.results ?? []).filter((r) => r && typeof r.url === 'string')
  if (results.length === 0) return `No results found for "${query}".`
  const lines: string[] = [`Web search results for "${query}":`, '']
  results.forEach((result, index) => {
    const title = typeof result.title === 'string' && result.title.trim().length > 0
      ? result.title.trim()
      : result.url ?? '(untitled)'
    lines.push(`${index + 1}. [${title}](${result.url})`)
    // AnySearch results carry both `snippet` and `content`; prefer the longer
    // body (`content`) when present, otherwise fall back to the snippet.
    const bodyText = (result.content ?? result.snippet ?? '').trim()
    if (bodyText.length > 0) {
      lines.push(`   ${bodyText}`)
    }
  })
  return lines.join('\n')
}

/* ------------------------------------------------------------------ */
/* Native-fetch page extraction                                       */
/* ------------------------------------------------------------------ */

/**
 * Fetch a URL with a 30s timeout and return its body as text. Never throws —
 * callers receive `{ ok: false, error }` instead (the alive tool iron rule).
 * The response body is limited to `WEB_FETCH_BODY_LIMIT` (1MB, truncated).
 *
 * SSRF redirect hardening (M-1): redirects are followed MANUALLY (up to
 * `WEB_REDIRECT_MAX` hops) instead of trusting `redirect: 'follow'`. Each hop's
 * target is validated with `isPrivateUrl` before the next request, so a public
 * URL that redirects into an internal/loopback/metadata address is rejected.
 * A redirect that cannot be followed safely is reported as an error.
 */
const WEB_REDIRECT_MAX = 3

async function fetchPageText(
  url: string,
  signal?: AbortSignal,
): Promise<{ ok: true; text: string; contentType: string | null } | { ok: false; error: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  const onExternalAbort = () => controller.abort()
  if (signal?.aborted) controller.abort()
  signal?.addEventListener('abort', onExternalAbort, { once: true })
  try {
    let current = url
    let response: Response
    for (let hop = 0; ; hop += 1) {
      if (hop > 0) {
        // A later hop must also pass the SSRF guard before we connect to it.
        if (isPrivateUrl(current)) {
          return { ok: false, error: `blocked: redirect target is a private/loopback URL (${current})` }
        }
      }
      response = await fetch(current, { headers: WEB_FETCH_HEADERS, redirect: 'manual', signal: controller.signal })
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location')
        if (!location) {
          return { ok: false, error: `HTTP ${response.status} redirect with no location header` }
        }
        if (hop >= WEB_REDIRECT_MAX) {
          return { ok: false, error: `too many redirects (max ${WEB_REDIRECT_MAX})` }
        }
        current = new URL(location, current).toString()
        continue
      }
      break
    }
    if (!response.ok) {
      return { ok: false, error: `HTTP ${response.status}${response.statusText ? ` (${response.statusText})` : ''}` }
    }
    const text = await response.text()
    // 1MB hard cap: a page larger than this is truncated (still a success —
    // the fetch tool only needs the body text, not the whole document).
    const clamped = text.length > WEB_FETCH_BODY_LIMIT ? text.slice(0, WEB_FETCH_BODY_LIMIT) : text
    return { ok: true, text: clamped, contentType: response.headers.get('content-type') }
  } catch (error) {
    const isTimeout = error instanceof Error && error.name === 'AbortError'
    return {
      ok: false,
      error: isTimeout
        ? `timed out after ${REQUEST_TIMEOUT_MS / 1000}s`
        : (error instanceof Error ? error.message : String(error)),
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onExternalAbort)
  }
}

/** Remove `<script>…</script>` and `<style>…</style>` blocks first. */
function stripScriptAndStyle(html: string): string {
  return html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
}

/** Replace block-level / line-break tags with a newline so text keeps shape. */
function blockTagsToNewlines(html: string): string {
  return html.replace(/<\/(p|div|li|h[1-6]|section|article|header|footer|blockquote|tr|table|ul|ol)>|<br\s*\/?>/gi, '\n')
}

/** Strip the remaining tags and collapse whitespace. */
function stripRemainingTags(html: string): string {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim()
}

/** Decode the common HTML entities (&amp; &lt; &gt; &quot; &#39; …). */
function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/gi, "'")
    .replace(/&apos;/gi, "'")
}

/** Very small tag-soup → text extractor (no HTMLRewriter on the Workers runtime). */
function htmlToText(html: string): string {
  return decodeHtmlEntities(stripRemainingTags(blockTagsToNewlines(stripScriptAndStyle(html))))
}

/**
 * Extract the `<title>` (best-effort) from an HTML document, or null.
 */
function extractTitle(html: string): string | null {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  if (!match) return null
  return decodeHtmlEntities(stripRemainingTags(match[1])).trim() || null
}

export async function executeWebSearch(
  _apiKey: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ToolResult> {
  try {
    const query = typeof args.query === 'string' ? args.query.trim() : ''
    if (!query) return { content: 'Tool "web_search" requires a non-empty "query" argument.', isError: true }

    let maxResults = DEFAULT_MAX_RESULTS
    if (args.max_results !== undefined) {
      if (
        typeof args.max_results !== 'number' ||
        !Number.isFinite(args.max_results) ||
        !Number.isInteger(args.max_results) ||
        args.max_results < 1 ||
        args.max_results > MAX_RESULTS_LIMIT
      ) {
        return { content: `Tool "web_search" requires "max_results" to be an integer between 1 and ${MAX_RESULTS_LIMIT}.`, isError: true }
      }
      maxResults = args.max_results
    }
    const depth = enumOrError(args.search_depth, 'search_depth', SEARCH_DEPTHS)
    if (!depth.ok) return { content: depth.message, isError: true }
    const topic = enumOrError(args.topic, 'topic', SEARCH_TOPICS)
    if (!topic.ok) return { content: topic.message, isError: true }
    const timeRange = enumOrError(args.time_range, 'time_range', TIME_RANGES)
    if (!timeRange.ok) return { content: timeRange.message, isError: true }
    for (const argName of ['start_date', 'end_date'] as const) {
      const v = args[argName]
      if (v !== undefined && v !== '' && typeof v !== 'string') {
        return { content: `Tool "web_search" requires "${argName}" to be a string (YYYY-MM-DD).`, isError: true }
      }
    }
    if (timeRange.value !== undefined && (args.start_date !== undefined || args.end_date !== undefined)) {
      if (args.start_date !== undefined && args.start_date !== '') return { content: 'Tool "web_search" cannot combine "time_range" with "start_date"/"end_date": they are mutually exclusive time filters.', isError: true }
      if (args.end_date !== undefined && args.end_date !== '') return { content: 'Tool "web_search" cannot combine "time_range" with "start_date"/"end_date": they are mutually exclusive time filters.', isError: true }
    }
    const includeDomains = stringListOrError(args.include_domains, 'include_domains')
    if (!includeDomains.ok) return { content: includeDomains.message, isError: true }
    const excludeDomains = stringListOrError(args.exclude_domains, 'exclude_domains')
    if (!excludeDomains.ok) return { content: excludeDomains.message, isError: true }

    // AnySearch anonymous search — no API key needed. The legacy
    // params above are still validated (bad combinations are rejected at the
    // tool boundary) but only `query` + `max_results` are sent on the wire.
    const body: Record<string, unknown> = { query, max_results: maxResults }

    let response: Response
    try {
      response = await webFetch(ANYSEARCH_SEARCH_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      }, signal)
    } catch (error) {
      const isTimeout = error instanceof Error && error.name === 'AbortError'
      const message = isTimeout
        ? `Web search failed: request to the search backend timed out after ${REQUEST_TIMEOUT_MS / 1000}s.`
        : `Web search failed: ${error instanceof Error ? error.message : String(error)}`
      return { content: message, isError: true }
    }

    if (!response.ok) {
      const errorText = await response.text().catch(() => '')
      return {
        content: `Web search failed: the search backend returned HTTP ${response.status}${response.statusText ? ` (${response.statusText})` : ''}.${errorText.trim() ? ` Response: ${snippet(errorText)}` : ''}`,
        isError: true,
      }
    }

    const payload = (await response.json()) as AnySearchResponse
    return { content: formatSearchResults(query, payload) }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { content: `Error executing tool "web_search": ${message}`, isError: true }
  }
}

/**
 * Fetch up to 5 public URLs directly with EdgeOne's runtime fetch and strip the
 * HTML to text locally — no API key needed. SSRF guard is retained.
 */
export async function executeWebFetch(
  _apiKey: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ToolResult> {
  try {
    if (!Array.isArray(args.urls) || args.urls.length === 0) {
      return { content: `Tool "web_fetch" requires "urls" to be a non-empty array of ${MIN_URLS}-${MAX_URLS} URL strings.`, isError: true }
    }
    const rawUrls = args.urls as unknown[]
    if (rawUrls.some((item) => typeof item !== 'string' || item.trim().length === 0)) {
      return { content: `Tool "web_fetch" requires "urls" to be a non-empty array of ${MIN_URLS}-${MAX_URLS} URL strings.`, isError: true }
    }
    const urls = rawUrls as string[]
    if (urls.length > MAX_URLS) {
      return { content: `Tool "web_fetch" requires at most ${MAX_URLS} urls (got ${urls.length}).`, isError: true }
    }
    // H3 (SSRF guard): refuse any private / loopback / link-local / metadata
    // URL so web_fetch can never be used to poke the internal network.
    const blocked = urls.find((u) => isPrivateUrl(u))
    if (blocked) {
      return { content: 'blocked: private/loopback URL', isError: true }
    }

    let maxChars = DEFAULT_MAX_CHARS
    if (args.max_chars !== undefined) {
      if (
        typeof args.max_chars !== 'number' ||
        !Number.isFinite(args.max_chars) ||
        !Number.isInteger(args.max_chars) ||
        args.max_chars < 100 ||
        args.max_chars > MAX_CHARS_LIMIT
      ) {
        return { content: `Tool "web_fetch" requires "max_chars" to be an integer between 100 and ${MAX_CHARS_LIMIT}.`, isError: true }
      }
      maxChars = args.max_chars
    }

    // Fetch each URL sequentially (parallel would multiply the load/risk).
    const lines: string[] = []
    let anyOk = false
    for (const raw of urls) {
      const url = raw.trim()
      const page = await fetchPageText(url, signal)
      if (!page.ok) {
        lines.push(`- [${url}] failed: ${page.error}`)
        continue
      }
      anyOk = true
      const title = extractTitle(page.text)
      const body = htmlToText(page.text)
      const heading = title ? `[${title}](${url})` : url
      lines.push(heading)
      if (body.trim().length > 0) lines.push(`   ${truncateText(body, maxChars)}`)
    }
    if (lines.length === 0) return { content: 'No page content fetched.', isError: true }
    if (!anyOk) return { content: lines.join('\n'), isError: true }
    return { content: lines.join('\n') }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { content: `Error executing tool "web_fetch": ${message}`, isError: true }
  }
}

/**
 * Download one public http(s) URL into Blob. The body is read as a stream,
 * capped at MAX_DOWNLOAD_BYTES (25MB — an error beyond), and stored under
 * `blob_key` (default: derived from the URL's filename). Returns
 * `{ blob_key, bytes, contentType }`. Never throws.
 */
export async function executeWebDownload(
  context: MakersContext,
  conversationId: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ToolResult> {
  try {
    const rawUrl = typeof args.url === 'string' ? args.url.trim() : ''
    if (!rawUrl) return { content: 'Tool "web_download" requires a non-empty "url" argument.', isError: true }
    let parsed: URL
    try {
      parsed = new URL(rawUrl)
    } catch {
      return { content: `Tool "web_download" requires a valid URL: ${rawUrl}`, isError: true }
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { content: `Tool "web_download" only supports http(s) URLs (got ${parsed.protocol}).`, isError: true }
    }
    // H3 (SSRF guard): the same private / loopback / link-local / metadata
    // host check as web_fetch.
    if (isPrivateUrl(rawUrl)) {
      return { content: 'blocked: private/loopback URL', isError: true }
    }

    // Default blob key: the filename from the URL path (e.g. /files/a.png → a.png).
    let blobKey = typeof args.blob_key === 'string' && args.blob_key.trim()
      ? args.blob_key.trim()
      : ''
    if (!blobKey) {
      const pathPart = parsed.pathname.split('/').filter(Boolean).pop() ?? ''
      const filename = decodeURIComponent(pathPart).replace(/[^a-zA-Z0-9._-]+/g, '_') || 'download.bin'
      blobKey = filename
    }
    const normalized = normalizeBlobKey(blobKey)
    if (!normalized) return { content: `Invalid blob_key '${blobKey}'.`, isError: true }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    const onExternalAbort = () => controller.abort()
    if (signal?.aborted) controller.abort()
    signal?.addEventListener('abort', onExternalAbort, { once: true })
    try {
      // M-1 redirect hardening: follow redirects manually (max 3 hops) and
      // validate every hop with isPrivateUrl, so a public URL that redirects
      // into the internal network is refused before the body is downloaded.
      let current = rawUrl
      let response: Response
      for (let hop = 0; ; hop += 1) {
        if (hop > 0 && isPrivateUrl(current)) {
          return {
            content: `Web download failed: blocked redirect target (private/loopback URL) ${current}`,
            isError: true,
          }
        }
        response = await fetch(current, { headers: WEB_FETCH_HEADERS, redirect: 'manual', signal: controller.signal })
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location')
          if (!location) {
            return {
              content: `Web download failed: HTTP ${response.status} redirect with no location header.`,
              isError: true,
            }
          }
          if (hop >= WEB_REDIRECT_MAX) {
            return { content: `Web download failed: too many redirects (max ${WEB_REDIRECT_MAX}).`, isError: true }
          }
          current = new URL(location, current).toString()
          continue
        }
        break
      }
      if (!response.ok) {
        return {
          content: `Web download failed: HTTP ${response.status}${response.statusText ? ` (${response.statusText})` : ''}.`,
          isError: true,
        }
      }
      const contentType = response.headers.get('content-type')
      if (!response.body) return { content: 'Web download failed: the response had no body.', isError: true }

      // Read the stream in chunks, enforcing the 25MB cap.
      const reader = response.body.getReader()
      const chunks: Uint8Array[] = []
      let total = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          total += value.byteLength
          if (total > MAX_DOWNLOAD_BYTES) {
            await reader.cancel().catch(() => {})
            return { content: `Web download failed: '${rawUrl}' is over ${Math.floor(MAX_DOWNLOAD_BYTES / 1024 / 1024)}MB.`, isError: true }
          }
          chunks.push(value)
        }
      }
      const all = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) {
        all.set(chunk, offset)
        offset += chunk.byteLength
      }

      const store = await getBlobStore()
      await store.set(scopedBlobKey(conversationId, normalized), all.buffer)
      return { content: `Downloaded ${rawUrl} → blob '${normalized}' (${total} bytes${contentType ? `, ${contentType}` : ''}).` }
    } catch (error) {
      const isTimeout = error instanceof Error && error.name === 'AbortError'
      const message = isTimeout
        ? `Web download failed: request timed out after ${REQUEST_TIMEOUT_MS / 1000}s.`
        : `Web download failed: ${error instanceof Error ? error.message : String(error)}`
      return { content: message, isError: true }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onExternalAbort)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { content: `Error executing tool "web_download": ${message}`, isError: true }
  }
}
