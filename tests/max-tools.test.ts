/**
 * Unit tests for `resolveMaxTools` — the operator-configurable per-round tool
 * budget behind `ALIVE_MAX_TOOLS` (chat + heartbeat share it).
 *
 * Reading rules (see `_shared.ts`):
 * - positive integer → that value, clamped to `MAX_TOOLS_PER_TURN_CAP` (8);
 * - `0` → tools disabled (callers pass `tools: []`, pure-text responder);
 * - unset / non-integer / negative → the default `MAX_TOOLS_PER_TURN` (4).
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_TOOLS_PER_TURN,
  MAX_TOOLS_PER_TURN_CAP,
  resolveMaxTools,
} from '../agents/_shared.ts'
import { makeContext } from './_helpers.ts'

function ctxWithEnv(extra: Record<string, string> = {}): ReturnType<typeof makeContext> {
  return makeContext({ env: extra })
}

describe('resolveMaxTools (ALIVE_MAX_TOOLS)', () => {
  test('unset env falls back to the default MAX_TOOLS_PER_TURN (4)', () => {
    assert.equal(resolveMaxTools(ctxWithEnv()), MAX_TOOLS_PER_TURN)
    assert.equal(resolveMaxTools(ctxWithEnv({})), MAX_TOOLS_PER_TURN)
  })

  test('empty / whitespace-only value falls back to the default', () => {
    assert.equal(resolveMaxTools(ctxWithEnv({ ALIVE_MAX_TOOLS: '' })), MAX_TOOLS_PER_TURN)
    assert.equal(resolveMaxTools(ctxWithEnv({ ALIVE_MAX_TOOLS: '   ' })), MAX_TOOLS_PER_TURN)
  })

  test('a positive integer uses that value (3 → 3)', () => {
    assert.equal(resolveMaxTools(ctxWithEnv({ ALIVE_MAX_TOOLS: '3' })), 3)
    assert.equal(resolveMaxTools(ctxWithEnv({ ALIVE_MAX_TOOLS: '1' })), 1)
    assert.equal(resolveMaxTools(ctxWithEnv({ ALIVE_MAX_TOOLS: '4' })), 4)
  })

  test('0 disables all tools (returns 0 → callers pass tools: [])', () => {
    assert.equal(resolveMaxTools(ctxWithEnv({ ALIVE_MAX_TOOLS: '0' })), 0)
  })

  test('an invalid / negative value falls back to the default (4)', () => {
    // envString() trims the value first, so leading/trailing whitespace around a
    // valid integer is stripped (" 3" → "3", valid). Mid-string whitespace/junk is
    // still rejected. So " 3" is NOT in this invalid list.
    const invalid = ['abc', '-1', '4.5', '1 2', 'four', '0x10', '1e3', '+3', '--', 'NaN']
    for (const raw of invalid) {
      assert.equal(resolveMaxTools(ctxWithEnv({ ALIVE_MAX_TOOLS: raw })), MAX_TOOLS_PER_TURN, `raw="${raw}"`)
    }
  })

  test('envString trims surrounding whitespace before the integer check ( 3 → 3)', () => {
    assert.equal(resolveMaxTools(ctxWithEnv({ ALIVE_MAX_TOOLS: ' 3' })), 3)
    assert.equal(resolveMaxTools(ctxWithEnv({ ALIVE_MAX_TOOLS: ' 8 ' })), 8)
  })

  test('an oversized value is clamped to MAX_TOOLS_PER_TURN_CAP (8)', () => {
    assert.equal(resolveMaxTools(ctxWithEnv({ ALIVE_MAX_TOOLS: '9' })), MAX_TOOLS_PER_TURN_CAP)
    assert.equal(resolveMaxTools(ctxWithEnv({ ALIVE_MAX_TOOLS: '100' })), MAX_TOOLS_PER_TURN_CAP)
    assert.equal(resolveMaxTools(ctxWithEnv({ ALIVE_MAX_TOOLS: '999999' })), MAX_TOOLS_PER_TURN_CAP)
  })

  test('leading zeros are accepted (007 → 7, 00 → 0)', () => {
    assert.equal(resolveMaxTools(ctxWithEnv({ ALIVE_MAX_TOOLS: '007' })), 7)
    assert.equal(resolveMaxTools(ctxWithEnv({ ALIVE_MAX_TOOLS: '00' })), 0)
  })
})
