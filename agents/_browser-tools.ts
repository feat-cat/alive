/**
 * EdgeOne-native browser automation tools (`browser_*`), backed by the
 * platform sandbox's real-Chromium browser surface (`context.sandbox.browser`).
 *
 * Unlike the raw `web_fetch` (which just fetches HTML and strips tags locally),
 * these drive a real Chromium + Playwright/CDP: JS-rendered pages, screenshots,
 * clicks, typing and in-page evaluation. They are gated on the sandbox having a
 * `browser` — when it is absent (or the whole sandbox is unavailable) the tools
 * return a clear "沙箱浏览器不可用" error instead of crashing, mirroring the
 * `workspace_*` `requireSandbox` guard.
 *
 * Iron rules: read only `context.env`, never throw (failures are
 * `{ isError: true }` results), and keep the model-context budget bounded.
 */
import { type MakersContext, type BrowserLike } from './_shared.ts'
import { writeBlobBytes } from './_blob-tools.ts'

export type ToolResult = { content: string; isError?: boolean }

/** Max HTML/result characters a browser tool returns to the model context. */
const BROWSER_TEXT_LIMIT = 4_000

/** Max base64 length for a screenshot stored into Blob (≈4MB, the gateway cap). */
const SCREENSHOT_MAX_BASE64 = Math.floor((4 * 1024 * 1024 * 4) / 3)

/** Blob key under which screenshots are stored: `screenshots/<ms>.png`. */
function screenshotBlobKey(ms: number): string {
  return `screenshots/${ms}.png`
}

/** Clamp a string to the model-context budget with an ellipsis marker. */
function clamp(text: string, maxChars = BROWSER_TEXT_LIMIT): string {
  const trimmed = text ?? ''
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}…[truncated]` : trimmed
}

/** Resolve the sandbox browser surface, or throw a friendly "unavailable" error. */
function requireBrowser(context: MakersContext): BrowserLike {
  if (!context.sandbox) {
    throw new Error('沙箱不可用：浏览器工具需要沙箱。请改用纯文本、blob_* 或 web_fetch。')
  }
  if (!context.sandbox.browser) {
    throw new Error('沙箱浏览器不可用：当前沙箱未暴露 browser 能力。请改用 web_fetch / web_download。')
  }
  return context.sandbox.browser
}

/** Best-effort stringify of an unknown platform result (JSON when possible). */
function stringifyResult(value: unknown): string {
  if (value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    const text = JSON.stringify(value)
    return text === undefined ? String(value) : text
  } catch {
    return String(value)
  }
}

/** Extract `{ base64Image }` (or `{ image }`) from a screenshot result. */
function screenshotBase64(result: unknown): string | null {
  if (result && typeof result === 'object') {
    const record = result as Record<string, unknown>
    const raw = record.base64Image ?? record.image ?? record.base64
    if (typeof raw === 'string' && raw.length > 0) return raw
  }
  return null
}

/** Decode a base64 string into bytes (EdgeOne Workers runtime: `atob`). */
function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/** browser_fetch: navigate a real browser to a URL, return rendered meta + HTML. */
export async function browserFetchTool(context: MakersContext, args: Record<string, unknown>): Promise<ToolResult> {
  try {
    const url = typeof args.url === 'string' ? args.url.trim() : ''
    if (!url) return { content: 'browser_fetch requires a non-empty "url".', isError: true }
    const browser = requireBrowser(context)
    // The platform browser API exposes `goto` for navigation (not `fetch`).
    const result = await browser.goto(url)
    const text = stringifyResult(result)
    // Prefer to summarize title/url first when the payload is object-like, so the
    // AI sees the page identity even when the HTML is huge and gets clamped.
    const record = result && typeof result === 'object' ? (result as Record<string, unknown>) : undefined
    const title = record && typeof record.title === 'string' ? record.title.trim() : ''
    const finalUrl = record && typeof record.url === 'string' ? record.url.trim() : url
    const html = record && typeof record.html === 'string' ? record.html : text
    const head = title ? `标题：${title}\nURL：${finalUrl}\n\n` : `URL：${finalUrl}\n\n`
    return { content: `${head}${clamp(html)}` }
  } catch (error) {
    return { content: error instanceof Error ? error.message : String(error), isError: true }
  }
}

/**
 * browser_screenshot: capture the current page (or `url`) as an image. When the
 * platform returns a `base64Image`, it is stored as a PNG blob under
 * `screenshots/<ms>.png` and the key is returned so the AI can follow up with
 * `blob_read <key> asMedia:true` to actually "see" it.
 */
export async function browserScreenshotTool(
  context: MakersContext,
  conversationId: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  try {
    const browser = requireBrowser(context)
    const url = typeof args.url === 'string' && args.url.trim() ? args.url.trim() : undefined
    const fullPage = args.fullPage === true
    const result = await browser.screenshot(url, fullPage)
    const base64 = screenshotBase64(result)
    if (base64 !== null) {
      if (base64.length > SCREENSHOT_MAX_BASE64) {
        return { content: 'browser_screenshot 截图过大（超 4MB），未存储。', isError: true }
      }
      const key = screenshotBlobKey(Date.now())
      await writeBlobBytes(context, conversationId, key, base64ToBytes(base64))
      return {
        content: `已截图并存为 blob '${key}'（PNG）。想看这张图，用 blob_read key='${key}' asMedia:true 调取。`,
      }
    }
    // No base64 — surface whatever the platform returned (clamped).
    const text = stringifyResult(result)
    return { content: text ? `截图完成：${clamp(text)}` : '截图完成（平台未返回图片数据）。' }
  } catch (error) {
    return { content: error instanceof Error ? error.message : String(error), isError: true }
  }
}

/** browser_click: click an element by CSS selector on the current page. */
export async function browserClickTool(context: MakersContext, args: Record<string, unknown>): Promise<ToolResult> {
  try {
    const selector = typeof args.selector === 'string' ? args.selector.trim() : ''
    if (!selector) return { content: 'browser_click requires a non-empty "selector".', isError: true }
    const browser = requireBrowser(context)
    await browser.click(selector)
    return { content: `已点击元素 ${selector}。` }
  } catch (error) {
    return { content: error instanceof Error ? error.message : String(error), isError: true }
  }
}

/** browser_type: type text into an element matched by a CSS selector. */
export async function browserTypeTool(context: MakersContext, args: Record<string, unknown>): Promise<ToolResult> {
  try {
    const selector = typeof args.selector === 'string' ? args.selector.trim() : ''
    const text = typeof args.text === 'string' ? args.text : ''
    if (!selector) return { content: 'browser_type requires a non-empty "selector".', isError: true }
    if (!text) return { content: 'browser_type requires non-empty "text" to type.', isError: true }
    const browser = requireBrowser(context)
    await browser.type(selector, text)
    return { content: `已在元素 ${selector} 输入文本。` }
  } catch (error) {
    return { content: error instanceof Error ? error.message : String(error), isError: true }
  }
}

/** browser_evaluate: run a script in the page context and return its result. */
export async function browserEvaluateTool(context: MakersContext, args: Record<string, unknown>): Promise<ToolResult> {
  try {
    const script = typeof args.script === 'string' ? args.script : ''
    if (!script) return { content: 'browser_evaluate requires a non-empty "script".', isError: true }
    const browser = requireBrowser(context)
    const result = await browser.evaluate(script)
    return { content: clamp(stringifyResult(result)) }
  } catch (error) {
    return { content: error instanceof Error ? error.message : String(error), isError: true }
  }
}
