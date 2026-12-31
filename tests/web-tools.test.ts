/**
 * Tests for the web executors (_web.ts): web_search (AnySearch anonymous
 * endpoint — no API key needed; notably the mutually-exclusive time filters)
 * and the web_fetch extract tool.
 *
 * `globalThis.fetch` is mocked per test and restored in `afterEach` — no
 * network dependency, mirroring the rest of the suite.
 */
import { afterEach, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mock } from 'node:test'
import { executeWebDownload, executeWebFetch, executeWebSearch, isPrivateUrl, setWebRetryForTesting } from '../agents/_web.ts'
import { injectBlobStoreForTesting } from '../agents/_blob-tools.ts'
import { SELF_ID } from '../agents/_shared.ts'
import { makeContext, makeMockBlobStore } from './_helpers.ts'

const API_KEY = 'test-api-key'

/** A canned AnySearch `/v1/search` success response (the anonymous shape). */
function anySearchResponse(): Response {
  return new Response(
    JSON.stringify({
      data: {
        results: [
          { title: 'AnySearch Docs', url: 'https://anysearch.com/docs', snippet: 'snippet text', content: 'full content text' },
        ],
        metadata: { total_results: 1 },
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

afterEach(() => {
  mock.restoreAll()
  injectBlobStoreForTesting(null)
  setWebRetryForTesting([0, 0])
})

describe('executeWebSearch time filters', () => {
  test('rejects time_range combined with start_date/end_date as mutually exclusive', async () => {
    const result = await executeWebSearch(API_KEY, { query: 'x', time_range: 'week', start_date: '2026-09-01' })
    assert.equal(result.isError, true)
    assert.match(result.content, /mutually exclusive/)

    const endOnly = await executeWebSearch(API_KEY, { query: 'x', time_range: 'month', end_date: '2026-09-30' })
    assert.equal(endOnly.isError, true)
    assert.match(endOnly.content, /mutually exclusive/)
  })

  test('accepts time_range alone or start/end dates alone and still searches (validation passes)', async () => {
    // No API key is needed anymore — a valid time-filter combo passes validation
    // and the request goes out to AnySearch (mocked below).
    mock.method(globalThis, 'fetch', async () => anySearchResponse())

    const rangeOnly = await executeWebSearch('', { query: 'x', time_range: 'day' })
    assert.equal(rangeOnly.isError, undefined)
    assert.ok(!rangeOnly.content.includes('mutually exclusive'), 'time_range alone is not a mutual-exclusion error')

    const datesOnly = await executeWebSearch('', { query: 'x', start_date: '2026-09-01', end_date: '2026-09-30' })
    assert.equal(datesOnly.isError, undefined)
    assert.ok(!datesOnly.content.includes('mutually exclusive'), 'dates alone are not a mutual-exclusion error')
  })

  test('empty-string time filters are treated as unset, not validation errors', async () => {
    // The model frequently fills optional args with "" — those must behave like
    // "not provided": no enum error, no mutual-exclusion error, search proceeds.
    mock.method(globalThis, 'fetch', async () => anySearchResponse())

    const allEmpty = await executeWebSearch('', { query: 'x', time_range: '', start_date: '', end_date: '' })
    assert.equal(allEmpty.isError, undefined)
    assert.ok(!allEmpty.content.includes('one of day'), 'empty time_range is not an enum error')
    assert.ok(!allEmpty.content.includes('mutually exclusive'), 'empty dates do not trip mutual-exclusion')

    const emptyRangeWithDates = await executeWebSearch('', { query: 'x', time_range: '', start_date: '2026-09-01' })
    assert.equal(emptyRangeWithDates.isError, undefined)
    assert.ok(!emptyRangeWithDates.content.includes('mutually exclusive'), 'empty time_range + real date is fine')
  })
})

describe('executeWebSearch via AnySearch (anonymous, no key)', () => {
  test('works without any API key and posts the AnySearch request shape', async () => {
    const captured: { url: string; body: Record<string, unknown> } = { url: '', body: {} }
    mock.method(globalThis, 'fetch', async (input: unknown, init?: RequestInit) => {
      captured.url = String(input)
      if (init?.body) captured.body = JSON.parse(String(init.body)) as Record<string, unknown>
      return anySearchResponse()
    })

    const result = await executeWebSearch('', { query: 'hello world', max_results: 3 })
    assert.equal(result.isError, undefined)
    assert.equal(captured.url, 'https://api.anysearch.com/v1/search')
    assert.deepEqual(captured.body, { query: 'hello world', max_results: 3 })
  })

  test('parses data.results[] title/url/content into the formatted output', async () => {
    mock.method(globalThis, 'fetch', async () => anySearchResponse())
    const result = await executeWebSearch('', { query: 'x' })
    assert.equal(result.isError, undefined)
    assert.match(result.content, /Web search results for "x":/)
    assert.match(result.content, /AnySearch Docs/)
    assert.match(result.content, /https:\/\/anysearch\.com\/docs/)
    // content is preferred over snippet in the body text.
    assert.match(result.content, /full content text/)
  })

  test('falls back to snippet when content is missing', async () => {
    mock.method(globalThis, 'fetch', async () =>
      new Response(
        JSON.stringify({
          data: {
            results: [{ title: 'T', url: 'https://example.com/x', snippet: 'only a snippet' }],
            metadata: { total_results: 1 },
          },
        }),
        { status: 200 },
      ))
    const result = await executeWebSearch('', { query: 'x' })
    assert.equal(result.isError, undefined)
    assert.match(result.content, /only a snippet/)
  })

  test('reports an empty result set', async () => {
    mock.method(globalThis, 'fetch', async () =>
      new Response(JSON.stringify({ data: { results: [], metadata: { total_results: 0 } } }), { status: 200 }))
    const result = await executeWebSearch('', { query: 'x' })
    assert.equal(result.isError, undefined)
    assert.match(result.content, /No results found for "x"/)
  })

  test('returns isError on a non-200 response', async () => {
    mock.method(globalThis, 'fetch', async () => new Response('bad gateway', { status: 502, statusText: 'Bad Gateway' }))
    const result = await executeWebSearch('', { query: 'x' })
    assert.equal(result.isError, true)
    assert.match(result.content, /HTTP 502/)
  })

  test('returns isError when fetch throws (network failure)', async () => {
    mock.method(globalThis, 'fetch', async () => {
      throw new Error('socket hang up')
    })
    const result = await executeWebSearch('', { query: 'x' })
    assert.equal(result.isError, true)
    assert.match(result.content, /socket hang up/)
  })
})

describe('executeWebFetch input validation', () => {
  test('rejects missing urls', async () => {
    const result = await executeWebFetch(API_KEY, {})
    assert.equal(result.isError, true)
    assert.match(result.content, /urls/)
  })

  test('rejects a non-array urls value', async () => {
    const result = await executeWebFetch(API_KEY, { urls: 'https://example.com' })
    assert.equal(result.isError, true)
    assert.match(result.content, /urls/)
  })

  test('rejects an empty / non-string urls array', async () => {
    const empty = await executeWebFetch(API_KEY, { urls: [] })
    assert.equal(empty.isError, true)
    assert.match(empty.content, /urls/)

    const nonString = await executeWebFetch(API_KEY, { urls: ['https://example.com', 42] })
    assert.equal(nonString.isError, true)
    assert.match(nonString.content, /urls/)

    const blank = await executeWebFetch(API_KEY, { urls: ['   '] })
    assert.equal(blank.isError, true)
    assert.match(blank.content, /urls/)
  })

  test('rejects more than 5 urls', async () => {
    const urls = Array.from({ length: 6 }, (_, i) => `https://example.com/${i + 1}`)
    const result = await executeWebFetch(API_KEY, { urls })
    assert.equal(result.isError, true)
    assert.match(result.content, /at most 5/)
  })

  test('rejects an out-of-range / non-integer max_chars', async () => {
    const tooSmall = await executeWebFetch(API_KEY, { urls: ['https://example.com'], max_chars: 50 })
    assert.equal(tooSmall.isError, true)
    assert.match(tooSmall.content, /max_chars/)

    const tooBig = await executeWebFetch(API_KEY, { urls: ['https://example.com'], max_chars: 9000 })
    assert.equal(tooBig.isError, true)
    assert.match(tooBig.content, /max_chars/)

    const fractional = await executeWebFetch(API_KEY, { urls: ['https://example.com'], max_chars: 1500.5 })
    assert.equal(fractional.isError, true)
    assert.match(fractional.content, /max_chars/)
  })

  test('returns isError when fetch throws (network failure)', async () => {
    mock.method(globalThis, 'fetch', async () => {
      throw new Error('socket hang up')
    })
    const result = await executeWebFetch(API_KEY, { urls: ['https://example.com/page'] })
    assert.equal(result.isError, true)
    assert.match(result.content, /socket hang up/)
  })

  test('returns isError when a page responds non-200', async () => {
    mock.method(globalThis, 'fetch', async () => new Response('bad gateway', { status: 502, statusText: 'Bad Gateway' }))
    const result = await executeWebFetch(API_KEY, { urls: ['https://example.com/page'] })
    assert.equal(result.isError, true)
    assert.match(result.content, /HTTP 502/)
  })
})

describe('executeWebFetch native fetch + local extraction', () => {
  test('fetches the page directly and strips tags to text', async () => {
    const captured: { url: string; init: RequestInit } = { url: '', init: {} }
    mock.method(globalThis, 'fetch', async (input: unknown, init?: RequestInit) => {
      captured.url = String(input)
      captured.init = init ?? {}
      const html =
        '<html><head><title>Example Page</title></head><body>' +
        '<style>.x{color:red}</style><script>var x=1;</script>' +
        '<h1>Hello</h1><p>Some <b>page</b> body text.</p><br>Second line' +
        '</body></html>'
      return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })
    })

    const result = await executeWebFetch(API_KEY, { urls: ['https://example.com/page'], max_chars: 500 })
    assert.equal(result.isError, undefined)
    assert.match(result.content, /Example Page/)
    assert.match(result.content, /Some page body text/)
    assert.ok(!result.content.includes('<script>'), 'script tags must be stripped')
    assert.ok(!result.content.includes('<style>'), 'style tags must be stripped')
    assert.equal(captured.url, 'https://example.com/page')
    const headers = captured.init.headers as Record<string, string>
    assert.ok(headers['User-Agent'], 'a browser-ish User-Agent is sent')
    assert.ok(headers['Accept-Language'], 'Accept-Language is sent')
  })

  test('truncates long page content to max_chars with an ellipsis', async () => {
    mock.method(globalThis, 'fetch', async () =>
      new Response(`<html><body>${'<p>A</p>'.repeat(200)}</body></html>`, { status: 200 }))

    const result = await executeWebFetch(API_KEY, { urls: ['https://example.com/long'], max_chars: 100 })
    assert.equal(result.isError, undefined)
    assert.ok(result.content.includes('…'))
    assert.ok(result.content.length < 200, 'content beyond max_chars must be cut off')
  })

  test('works without any API key', async () => {
    let called = false
    mock.method(globalThis, 'fetch', async () => {
      called = true
      return new Response('<html><body><p>free text</p></body></html>', { status: 200 })
    })
    const result = await executeWebFetch('', { urls: ['https://example.com'] })
    assert.equal(result.isError, undefined)
    assert.match(result.content, /free text/)
    assert.equal(called, true)
  })

  test('marks a failed URL but keeps the others (partial failure)', async () => {
    mock.method(globalThis, 'fetch', async (input: unknown) => {
      const url = String(input)
      if (url.includes('bad')) return new Response('nope', { status: 404 })
      return new Response('<html><body><p>good page</p></body></html>', { status: 200 })
    })
    const result = await executeWebFetch(API_KEY, { urls: ['https://example.com/good', 'https://example.com/bad'] })
    assert.equal(result.isError, undefined)
    assert.match(result.content, /good page/)
    assert.match(result.content, /https:\/\/example\.com\/bad/)
    assert.match(result.content, /failed/)
    assert.match(result.content, /HTTP 404/)
  })

  test('a single failed page surfaces as isError', async () => {
    mock.method(globalThis, 'fetch', async () => new Response('oops', { status: 500 }))
    const result = await executeWebFetch(API_KEY, { urls: ['https://example.com/page'] })
    assert.equal(result.isError, true)
    assert.match(result.content, /HTTP 500/)
  })

  test('M-1: manually follows a public redirect to a public target', async () => {
    const seen: string[] = []
    mock.method(globalThis, 'fetch', async (input: unknown) => {
      const url = String(input)
      seen.push(url)
      if (url === 'https://example.com/start') {
        return new Response(null, { status: 302, headers: { location: 'https://example.com/target' } })
      }
      return new Response('<html><body><p>landed</p></body></html>', { status: 200 })
    })
    const result = await executeWebFetch(API_KEY, { urls: ['https://example.com/start'] })
    assert.equal(result.isError, undefined)
    assert.match(result.content, /landed/)
    assert.deepEqual(seen, ['https://example.com/start', 'https://example.com/target'])
  })

  test('M-1: a redirect into a private/loopback target is blocked (SSRF bypass)', async () => {
    let fetchCalls = 0
    mock.method(globalThis, 'fetch', async (input: unknown) => {
      fetchCalls += 1
      const url = String(input)
      if (url === 'https://public.example/start') {
        return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/internal' } })
      }
      return new Response('x', { status: 200 })
    })
    const result = await executeWebFetch(API_KEY, { urls: ['https://public.example/start'] })
    assert.equal(result.isError, true)
    assert.match(result.content, /private\/loopback|blocked/)
    assert.equal(fetchCalls, 1, 'the private target must never be fetched')
  })

  test('M-1: a redirect chain longer than 3 hops is rejected', async () => {
    mock.method(globalThis, 'fetch', async (input: unknown) => {
      const url = String(input)
      const n = Number(url.slice(-1))
      return new Response(null, { status: 302, headers: { location: `https://example.com/${n + 1}` } })
    })
    const result = await executeWebFetch(API_KEY, { urls: ['https://example.com/0'] })
    assert.equal(result.isError, true)
    assert.match(result.content, /redirects/)
  })
})

describe('executeWebDownload', () => {
  test('downloads a URL body into Blob and reports bytes/contentType', async () => {
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    let capturedUrl = ''
    mock.method(globalThis, 'fetch', async (input: unknown) => {
      capturedUrl = String(input)
      return new Response('file-body', { status: 200, headers: { 'content-type': 'text/plain' } })
    })
    const result = await executeWebDownload(makeContext({}), SELF_ID, { url: 'https://example.com/files/a.txt', blob_key: 'downloads/a.txt' })
    assert.equal(result.isError, undefined)
    assert.match(result.content, /downloads\/a\.txt/)
    assert.match(result.content, /9 bytes/)
    assert.match(result.content, /text\/plain/)
    assert.equal(capturedUrl, 'https://example.com/files/a.txt')
    assert.equal(blob.blobMap.get('projects/eo-self/downloads/a.txt'), 'file-body')
  })

  test('defaults blob_key from the URL filename', async () => {
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    mock.method(globalThis, 'fetch', async () => new Response('x', { status: 200 }))
    const result = await executeWebDownload(makeContext({}), SELF_ID, { url: 'https://example.com/path/pic.png' })
    assert.equal(result.isError, undefined)
    assert.match(result.content, /pic\.png/)
    assert.equal(blob.blobMap.has('projects/eo-self/pic.png'), true)
  })

  test('rejects missing/invalid/non-http URLs', async () => {
    const noUrl = await executeWebDownload(makeContext({}), SELF_ID, {})
    assert.equal(noUrl.isError, true)
    assert.match(noUrl.content, /url/)

    const notHttp = await executeWebDownload(makeContext({}), SELF_ID, { url: 'ftp://example.com/x' })
    assert.equal(notHttp.isError, true)
    assert.match(notHttp.content, /http\(s\)/)
  })

  test('blocks a private URL before any request (SSRF)', async () => {
    let fetchCalled = false
    mock.method(globalThis, 'fetch', async () => {
      fetchCalled = true
      return new Response('x', { status: 200 })
    })
    const result = await executeWebDownload(makeContext({}), SELF_ID, { url: 'http://127.0.0.1/secret' })
    assert.equal(result.isError, true)
    assert.match(result.content, /blocked: private\/loopback URL/)
    assert.equal(fetchCalled, false, 'no outbound request must reach a private URL')
  })

  test('returns isError on a non-200 response', async () => {
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    mock.method(globalThis, 'fetch', async () => new Response('gone', { status: 404 }))
    const result = await executeWebDownload(makeContext({}), SELF_ID, { url: 'https://example.com/missing' })
    assert.equal(result.isError, true)
    assert.match(result.content, /HTTP 404/)
    assert.equal(blob.blobMap.size, 0, 'nothing may be stored on failure')
  })

  test('returns isError when the download exceeds the 25MB cap', async () => {
    const blob = makeMockBlobStore()
    injectBlobStoreForTesting(blob)
    mock.method(globalThis, 'fetch', async () => {
      const encoder = new TextEncoder()
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const chunk = encoder.encode('x'.repeat(1024 * 1024))
          for (let i = 0; i < 26; i += 1) controller.enqueue(chunk)
          controller.close()
        },
      })
      return new Response(body, { status: 200 })
    })
    const result = await executeWebDownload(makeContext({}), SELF_ID, { url: 'https://example.com/big.bin' })
    assert.equal(result.isError, true)
    assert.match(result.content, /25MB/)
    assert.equal(blob.blobMap.size, 0, 'oversized body must never be stored')
  })

  test('returns isError when fetch throws (network failure)', async () => {
    mock.method(globalThis, 'fetch', async () => {
      throw new Error('socket hang up')
    })
    const result = await executeWebDownload(makeContext({}), SELF_ID, { url: 'https://example.com/page' })
    assert.equal(result.isError, true)
    assert.match(result.content, /socket hang up/)
  })
})

describe('isPrivateUrl (H3 SSRF guard)', () => {
  test('flags loopback and private IPv4 ranges', () => {
    assert.equal(isPrivateUrl('http://127.0.0.1/x'), true)
    assert.equal(isPrivateUrl('http://localhost/x'), true)
    assert.equal(isPrivateUrl('http://10.0.0.1/x'), true)
    assert.equal(isPrivateUrl('http://172.16.0.1/x'), true)
    assert.equal(isPrivateUrl('http://172.31.255.255/x'), true)
    assert.equal(isPrivateUrl('http://192.168.1.1/x'), true)
    assert.equal(isPrivateUrl('http://169.254.169.254/latest/meta-data/'), true)
    assert.equal(isPrivateUrl('http://0.0.0.0/x'), true)
  })

  test('flags IPv6 loopback and link-local', () => {
    assert.equal(isPrivateUrl('http://[::1]/x'), true)
    assert.equal(isPrivateUrl('http://[fe80::1]/x'), true)
  })

  test('flags metadata hostnames', () => {
    assert.equal(isPrivateUrl('http://metadata.google.internal/x'), true)
  })

  test('allows public hosts', () => {
    assert.equal(isPrivateUrl('https://example.com/page'), false)
    assert.equal(isPrivateUrl('https://example.com/search'), false)
  })

  test('executeWebFetch blocks a private URL before any request is made', async () => {
    let fetchCalled = false
    mock.method(globalThis, 'fetch', async () => {
      fetchCalled = true
      return new Response('{}', { status: 200 })
    })
    const result = await executeWebFetch(API_KEY, { urls: ['http://127.0.0.1/secret'] })
    assert.equal(result.isError, true)
    assert.match(result.content, /blocked: private\/loopback URL/)
    assert.equal(fetchCalled, false, 'no outbound request must reach a private URL')
  })
})
