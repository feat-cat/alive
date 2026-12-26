/**
 * Tests for the EdgeOne-native browser tools (_browser-tools.ts) and their
 * registration in _tools.ts buildTools.
 *
 * The platform browser surface is mocked as a fake `context.sandbox.browser`
 * (`BrowserLike`); the screenshot path uses the injected Blob fake so the PNG is
 * written without any network. No real Chromium is touched.
 */
import { afterEach, describe, test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { injectBlobStoreForTesting } from '../agents/_blob-tools.ts'
import type { MakersContext } from '../agents/_shared.ts'
import { SELF_ID } from '../agents/_shared.ts'
import { buildTools } from '../agents/_tools.ts'
import {
  browserClickTool,
  browserEvaluateTool,
  browserFetchTool,
  browserScreenshotTool,
  browserTypeTool,
} from '../agents/_browser-tools.ts'
import { makeContext, makeMockBlobStore, type MockBlobStore } from './_helpers.ts'

/** A fake `context.sandbox.browser` whose calls are recorded for assertions. */
interface FakeBrowser {
  calls: string[]
  fetch: () => Promise<unknown>
  screenshot: () => Promise<unknown>
  click: () => Promise<unknown>
  type: () => Promise<unknown>
  evaluate: () => Promise<unknown>
}

function makeFakeBrowser(handlers: {
  fetch?: () => unknown
  screenshot?: () => unknown
  click?: () => unknown
  type?: () => unknown
  evaluate?: () => unknown
} = {}): FakeBrowser {
  const calls: string[] = []
  return {
    calls,
    fetch: async () => {
      calls.push('fetch')
      return handlers.fetch?.() ?? { url: 'https://example.com', title: 'Example', html: '<p>hi</p>' }
    },
    screenshot: async () => {
      calls.push('screenshot')
      return handlers.screenshot?.() ?? {}
    },
    click: async () => {
      calls.push('click')
      return handlers.click?.() ?? { ok: true }
    },
    type: async () => {
      calls.push('type')
      return handlers.type?.() ?? { ok: true }
    },
    evaluate: async () => {
      calls.push('evaluate')
      return handlers.evaluate?.() ?? { ok: true }
    },
  }
}

/** Build a MakersContext whose sandbox carries the given browser (or none). */
function contextWithBrowser(browser?: unknown): MakersContext {
  return makeContext({ sandbox: { commands: { run: async () => ({ stdout: '', stderr: '', exitCode: 0 }) }, files: {} as never, browser } as never })
}

afterEach(() => {
  mock.restoreAll()
  injectBlobStoreForTesting(null)
})

describe('browser tools registration (buildTools)', () => {
  test('registers all five browser_* tools with flat property-map parameters', () => {
    const tools = buildTools({ context: makeContext({}), conversationId: SELF_ID })
    const names = tools.definitions.map((d) => d.name)

    for (const name of ['browser_fetch', 'browser_screenshot', 'browser_click', 'browser_type', 'browser_evaluate']) {
      assert.ok(names.includes(name), `${name} is registered`)
    }

    const byName = new Map(tools.definitions.map((d) => [d.name, d]))
    const paramsOf = (name: string): Record<string, unknown> =>
      (byName.get(name)?.parameters ?? {}) as Record<string, unknown>

    // browser_fetch: one required `url`.
    const fetchParams = paramsOf('browser_fetch')
    assert.deepEqual(fetchParams, { url: fetchParams.url })

    // browser_screenshot: optional `url` + optional boolean `fullPage`.
    const shot = paramsOf('browser_screenshot')
    assert.equal((shot.url as { type: string }).type, 'string')
    assert.equal((shot.fullPage as { type: string }).type, 'boolean')

    // browser_click / browser_evaluate: one required arg.
    const clickParams = paramsOf('browser_click')
    assert.deepEqual(clickParams, { selector: clickParams.selector })
    const evaluateParams = paramsOf('browser_evaluate')
    assert.deepEqual(evaluateParams, { script: evaluateParams.script })

    // browser_type: selector + text.
    const type = paramsOf('browser_type')
    assert.equal((type.selector as { type: string }).type, 'string')
    assert.equal((type.text as { type: string }).type, 'string')
  })

  test('browser tools run through the registry and call context.sandbox.browser', async () => {
    const fake = makeFakeBrowser({
      evaluate: () => 'document.title = "T"; document.title',
    })
    const tools = buildTools({ context: contextWithBrowser(fake), conversationId: SELF_ID })

    const click = await tools.run('browser_click', { selector: '#btn' })
    assert.equal(click.isError, undefined)
    assert.match(click.content, /#btn/)
    assert.ok(fake.calls.includes('click'))

    const typed = await tools.run('browser_type', { selector: 'input[name=q]', text: 'hello' })
    assert.equal(typed.isError, undefined)
    assert.ok(fake.calls.includes('type'))

    const evaled = await tools.run('browser_evaluate', { script: 'x' })
    assert.equal(evaled.isError, undefined)
    assert.ok(fake.calls.includes('evaluate'))
  })

  test('browser tools return a friendly error when the sandbox has no browser (no crash)', async () => {
    // A sandbox that exists but exposes no `browser`.
    const tools = buildTools({ context: makeContext({ sandbox: {} as never }), conversationId: SELF_ID })

    for (const [name, args] of Object.entries({
      browser_fetch: { url: 'https://example.com' },
      browser_screenshot: {},
      browser_click: { selector: '#btn' },
      browser_type: { selector: '#q', text: 'hi' },
      browser_evaluate: { script: '1 + 1' },
    })) {
      const result = await tools.run(name, args)
      assert.equal(result.isError, true, `${name} must be an error`)
      assert.match(result.content, /沙箱浏览器不可用/)
    }
  })

  test('browser tools return a friendly error when the sandbox itself is missing (no crash)', async () => {
    const tools = buildTools({ context: makeContext({}), conversationId: SELF_ID })
    const result = await tools.run('browser_fetch', { url: 'https://example.com' })
    assert.equal(result.isError, true)
    assert.match(result.content, /沙箱不可用/)
  })
})

describe('browser tool executors', () => {
  test('browserFetchTool returns rendered title/url/html (clamped)', async () => {
    const fake = makeFakeBrowser({
      fetch: () => ({ url: 'https://example.com/x', title: 'My SPA', html: '<h1>loaded</h1>' }),
    })
    const result = await browserFetchTool(contextWithBrowser(fake), { url: 'https://example.com/x' })
    assert.equal(result.isError, undefined)
    assert.match(result.content, /标题：My SPA/)
    assert.match(result.content, /loaded/)
    assert.ok(fake.calls.includes('fetch'))
  })

  test('browserFetchTool requires a url', async () => {
    const result = await browserFetchTool(contextWithBrowser(makeFakeBrowser()), {})
    assert.equal(result.isError, true)
    assert.match(result.content, /url/)
  })

  test('browserFetchTool clamps very long HTML to the context budget', async () => {
    const fake = makeFakeBrowser({ fetch: () => ({ url: 'u', title: 't', html: 'A'.repeat(10_000) }) })
    const result = await browserFetchTool(contextWithBrowser(fake), { url: 'https://x' })
    assert.equal(result.isError, undefined)
    assert.ok(result.content.length < 4_500, 'long HTML is truncated')
    assert.ok(result.content.includes('…[truncated]'))
  })

  test('browserScreenshotTool stores the returned base64Image as a PNG blob', async () => {
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    // base64 of "abc" (any bytes; the key extension makes it a PNG).
    const fake = makeFakeBrowser({ screenshot: () => ({ base64Image: 'YWJj' }) })
    const result = await browserScreenshotTool(contextWithBrowser(fake), SELF_ID, {})
    assert.equal(result.isError, undefined)
    assert.match(result.content, /screenshots\/\d+\.png/)
    assert.match(result.content, /asMedia:true/)
    // Exactly one screenshot blob was written.
    const keys = [...blob.blobMap.keys()].filter((k) => k.startsWith('projects/eo-self/screenshots/'))
    assert.equal(keys.length, 1)
    assert.ok(keys[0].endsWith('.png'))
  })

  test('browserScreenshotTool handles fullPage and returns a summary when no base64', async () => {
    const fake = makeFakeBrowser({ screenshot: () => 'captured' })
    const result = await browserScreenshotTool(contextWithBrowser(fake), SELF_ID, { fullPage: true })
    assert.equal(result.isError, undefined)
    assert.match(result.content, /截图完成/)
    assert.ok(fake.calls.includes('screenshot'))
  })

  test('browserClickTool requires a selector; browserTypeTool requires selector + text', async () => {
    const click = await browserClickTool(contextWithBrowser(makeFakeBrowser()), {})
    assert.equal(click.isError, true)
    assert.match(click.content, /selector/)

    const noSelector = await browserTypeTool(contextWithBrowser(makeFakeBrowser()), { text: 'hi' })
    assert.equal(noSelector.isError, true)
    assert.match(noSelector.content, /selector/)

    const noText = await browserTypeTool(contextWithBrowser(makeFakeBrowser()), { selector: '#q' })
    assert.equal(noText.isError, true)
    assert.match(noText.content, /text/)
  })

  test('browserEvaluateTool requires a script and returns its result', async () => {
    const missing = await browserEvaluateTool(contextWithBrowser(makeFakeBrowser()), {})
    assert.equal(missing.isError, true)
    assert.match(missing.content, /script/)

    const fake = makeFakeBrowser({ evaluate: () => ({ readyState: 'complete' }) })
    const result = await browserEvaluateTool(contextWithBrowser(fake), { script: 'document.readyState' })
    assert.equal(result.isError, undefined)
    assert.match(result.content, /complete/)
    assert.ok(fake.calls.includes('evaluate'))
  })

  test('a throwing browser call degrades to an isError result (never throws)', async () => {
    const fake = makeFakeBrowser({ click: () => { throw new Error('element not found') } })
    const result = await browserClickTool(contextWithBrowser(fake), { selector: '#missing' })
    assert.equal(result.isError, true)
    assert.match(result.content, /element not found/)
  })
})
