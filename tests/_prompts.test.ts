/**
 * Tests for the externalized prompt module (`agents/_prompts.ts` — `prompt` /
 * `replacePrompt`) and the repo-root `prompts.json` they read.
 *
 * The module imports the JSON at build time (never reads the filesystem), so
 * these tests pin both the reader behaviour (fallback on missing/invalid keys)
 * and the invariant that an unmodified repo behaves byte-identically with or
 * without the JSON — the in-code fallback defaults MUST mirror the JSON.
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { prompt, replacePrompt, DEFAULTS } from '../agents/_prompts.ts'
import { HEARTBEAT_SYSTEM } from '../agents/heartbeat.ts'
import { INITIAL_MEMORY_SEED } from '../agents/_memory.ts'
import { VISION_UNSUPPORTED_NOTE, TOOL_ONLY_REPLY_NOTE } from '../agents/_llm.ts'
import promptsJson from '../prompts.json' with { type: 'json' }

describe('prompt()', () => {
  test('returns the prompts.json value for every known key', () => {
    const keys = [
      'PERSONA_HEAD',
      'CHAT_MODE',
      'HEARTBEAT_SYSTEM',
      'MEMORY_SEED',
      'COMPACT_SYSTEM',
      'HEARTBEAT_SOLITUDE',
      'HEARTBEAT_REPLY_USER',
      'VISION_UNSUPPORTED_NOTE',
      'TOOL_ONLY_REPLY_NOTE',
      'FILE_REFERENCE',
    ] as const
    for (const key of keys) {
      const value = prompt(key)
      const raw = (promptsJson as Record<string, unknown>)[key]
      assert.equal(value, raw, `prompt(${key}) mirrors prompts.json`)
    }
  })

  test('falls back to the in-code default when the JSON field is missing', () => {
    const raw = promptsJson as Record<string, unknown>
    const saved = raw.HEARTBEAT_SOLITUDE
    try {
      delete raw.HEARTBEAT_SOLITUDE
      // A missing key must not crash — it degrades to the built-in default.
      assert.equal(prompt('HEARTBEAT_SOLITUDE'), '此刻想做什么就做什么。你可以探索你的环境、了解一下世界、或者布置一个任务锻炼自己。如果你的决定需要工具，直接调用它们。')
    } finally {
      raw.HEARTBEAT_SOLITUDE = saved
    }
  })

  test('a supplied defaults argument wins when the JSON field is missing', () => {
    const raw = promptsJson as Record<string, unknown>
    const saved = raw.HEARTBEAT_SOLITUDE
    try {
      delete raw.HEARTBEAT_SOLITUDE
      assert.equal(prompt('HEARTBEAT_SOLITUDE', 'custom fallback'), 'custom fallback')
    } finally {
      raw.HEARTBEAT_SOLITUDE = saved
    }
  })

  test('a non-string JSON value degrades to the default instead of crashing', () => {
    const raw = promptsJson as Record<string, unknown>
    const saved = raw.TOOL_ONLY_REPLY_NOTE
    try {
      raw.TOOL_ONLY_REPLY_NOTE = 42
      assert.equal(prompt('TOOL_ONLY_REPLY_NOTE'), '[这一次对话只有工具调用，没有留下什么……]')
    } finally {
      raw.TOOL_ONLY_REPLY_NOTE = saved
    }
  })

  test('the in-code fallback defaults mirror prompts.json (unmodified repo is byte-identical)', () => {
    // Every DEFAULTS entry must equal the JSON text exactly — a drift here
    // would change agent behaviour on deploy. Pins all keys (previously only a
    // hand-picked four were covered, leaving e.g. PERSONA_HEAD/COMPACT_SYSTEM/
    // CHAT_MODE unpinned).
    for (const [key, value] of Object.entries(DEFAULTS)) {
      assert.equal(value, (promptsJson as Record<string, unknown>)[key], `DEFAULTS.${key} mirrors prompts.json`)
    }
    // The exported constants are read through prompt(), so they must equal the
    // JSON text exactly too.
    assert.equal(HEARTBEAT_SYSTEM, (promptsJson as Record<string, unknown>).HEARTBEAT_SYSTEM)
    assert.equal(INITIAL_MEMORY_SEED, (promptsJson as Record<string, unknown>).MEMORY_SEED)
    assert.equal(VISION_UNSUPPORTED_NOTE, (promptsJson as Record<string, unknown>).VISION_UNSUPPORTED_NOTE)
    assert.equal(TOOL_ONLY_REPLY_NOTE, (promptsJson as Record<string, unknown>).TOOL_ONLY_REPLY_NOTE)
  })
})

describe('replacePrompt()', () => {
  test('fills every occurrence of each placeholder', () => {
    const out = replacePrompt('现在是 $TIME。\n$MEMORY\n$TIME', {
      TIME: '2026-09-18 星期五 14:30',
      MEMORY: '我叫小蓝',
    })
    assert.equal(out, '现在是 2026-09-18 星期五 14:30。\n我叫小蓝\n2026-09-18 星期五 14:30')
  })

  test('leaves an unknown/missing placeholder literal (partial fills never drop text)', () => {
    const out = replacePrompt('$TIME 和 $MISSING', { TIME: '09:30' })
    assert.equal(out, '09:30 和 $MISSING')
  })

  test('replacePrompt is order-safe with distinct marker names', () => {
    const out = replacePrompt('$A $B $A', { A: 'x', B: 'y' })
    assert.equal(out, 'x y x')
  })
})
