/**
 * Unit tests for `resolveTurnTimeoutMs` — the operator-configurable whole-turn
 * wall-clock budget behind `ALIVE_TURN_TIMEOUT_MS` (heartbeat + chat + sandbox
 * commands all share it). See `_shared.ts`.
 *
 * Reading rules:
 * - positive unsigned integer → that many ms bound the whole turn;
 * - `0` / unset / empty / whitespace / negative / non-numeric → `undefined`
 *   (UNLIMITED: no wall-clock abort is armed; the turn is bounded only by the
 *   tool-count budget + the platform ceiling).
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { TURN_TIMEOUT_ENV, resolveTurnTimeoutMs } from '../agents/_shared.ts'
import { makeContext } from './_helpers.ts'

function ctxWithEnv(extra: Record<string, string> = {}): ReturnType<typeof makeContext> {
  return makeContext({ env: extra })
}

describe('resolveTurnTimeoutMs (ALIVE_TURN_TIMEOUT_MS)', () => {
  test('unset env means UNLIMITED (undefined)', () => {
    assert.equal(resolveTurnTimeoutMs(ctxWithEnv()), undefined)
    assert.equal(resolveTurnTimeoutMs(ctxWithEnv({})), undefined)
  })

  test('0 disables the wall clock (returns undefined = UNLIMITED)', () => {
    assert.equal(resolveTurnTimeoutMs(ctxWithEnv({ [TURN_TIMEOUT_ENV]: '0' })), undefined)
    assert.equal(resolveTurnTimeoutMs(ctxWithEnv({ [TURN_TIMEOUT_ENV]: '00' })), undefined)
  })

  test('a positive integer is the ms budget', () => {
    assert.equal(resolveTurnTimeoutMs(ctxWithEnv({ [TURN_TIMEOUT_ENV]: '30000' })), 30_000)
    assert.equal(resolveTurnTimeoutMs(ctxWithEnv({ [TURN_TIMEOUT_ENV]: '1' })), 1)
    assert.equal(resolveTurnTimeoutMs(ctxWithEnv({ [TURN_TIMEOUT_ENV]: '120000' })), 120_000)
  })

  test('empty / whitespace-only falls back to UNLIMITED', () => {
    assert.equal(resolveTurnTimeoutMs(ctxWithEnv({ [TURN_TIMEOUT_ENV]: '' })), undefined)
    assert.equal(resolveTurnTimeoutMs(ctxWithEnv({ [TURN_TIMEOUT_ENV]: '   ' })), undefined)
  })

  test('an invalid / negative / non-integer value falls back to UNLIMITED', () => {
    // envString() trims leading/trailing whitespace, so " 30000" IS valid. Mid-string
    // junk / signs / decimals are rejected.
    const invalid = ['abc', '-1', '4.5', '1 2', 'four', '0x10', '1e3', '+3', '--', 'NaN', '12.0']
    for (const raw of invalid) {
      assert.equal(resolveTurnTimeoutMs(ctxWithEnv({ [TURN_TIMEOUT_ENV]: raw })), undefined, `raw="${raw}"`)
    }
  })

  test('envString trims surrounding whitespace before the integer check', () => {
    assert.equal(resolveTurnTimeoutMs(ctxWithEnv({ [TURN_TIMEOUT_ENV]: ' 30000' })), 30_000)
    assert.equal(resolveTurnTimeoutMs(ctxWithEnv({ [TURN_TIMEOUT_ENV]: ' 60000 ' })), 60_000)
  })

  test('reads context.env only — a non-string env value degrades to UNLIMITED', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const context = makeContext({ env: { [TURN_TIMEOUT_ENV]: 12345 } as unknown as Record<string, string> })
    assert.equal(resolveTurnTimeoutMs(context), undefined)
  })
})
