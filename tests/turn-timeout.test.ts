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
import { describe, test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { TURN_TIMEOUT_ENV, PLAY_TURN_TIMEOUT_MS, resolveTurnTimeoutMs } from '../agents/_shared.ts'
import { createTurnBudget } from '../agents/chat.ts'
import { makeContext } from './_helpers.ts'

function ctxWithEnv(extra: Record<string, string> = {}): ReturnType<typeof makeContext> {
  return makeContext({ env: extra })
}

describe('resolveTurnTimeoutMs (ALIVE_TURN_TIMEOUT_MS)', () => {
  test('unset env falls back to the default heartbeat budget PLAY_TURN_TIMEOUT_MS', () => {
    assert.equal(resolveTurnTimeoutMs(ctxWithEnv()), PLAY_TURN_TIMEOUT_MS)
    assert.equal(resolveTurnTimeoutMs(ctxWithEnv({})), PLAY_TURN_TIMEOUT_MS)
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

  test('empty / whitespace-only falls back to the default budget', () => {
    assert.equal(resolveTurnTimeoutMs(ctxWithEnv({ [TURN_TIMEOUT_ENV]: '' })), PLAY_TURN_TIMEOUT_MS)
    assert.equal(resolveTurnTimeoutMs(ctxWithEnv({ [TURN_TIMEOUT_ENV]: '   ' })), PLAY_TURN_TIMEOUT_MS)
  })

  test('an invalid / negative / non-integer value falls back to the default budget', () => {
    // envString() trims leading/trailing whitespace, so " 30000" IS valid. Mid-string
    // junk / signs / decimals are rejected and treated like unset (the default budget).
    const invalid = ['abc', '-1', '4.5', '1 2', 'four', '0x10', '1e3', '+3', '--', 'NaN', '12.0']
    for (const raw of invalid) {
      assert.equal(resolveTurnTimeoutMs(ctxWithEnv({ [TURN_TIMEOUT_ENV]: raw })), PLAY_TURN_TIMEOUT_MS, `raw="${raw}"`)
    }
  })

  test('envString trims surrounding whitespace before the integer check', () => {
    assert.equal(resolveTurnTimeoutMs(ctxWithEnv({ [TURN_TIMEOUT_ENV]: ' 30000' })), 30_000)
    assert.equal(resolveTurnTimeoutMs(ctxWithEnv({ [TURN_TIMEOUT_ENV]: ' 60000 ' })), 60_000)
  })

  test('reads context.env only — a non-string env value degrades to the default budget', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const context = makeContext({ env: { [TURN_TIMEOUT_ENV]: 12345 } as unknown as Record<string, string> })
    assert.equal(resolveTurnTimeoutMs(context), PLAY_TURN_TIMEOUT_MS)
  })
})

describe('createTurnBudget (chat wall-clock budget)', () => {
  test('an undefined budget does NOT arm a timer — it stays unlimited forever', async () => {
    // Env unset/0/invalid resolves to `undefined` (unlimited). P1-1 regression:
    // a default-parameter fallback used to silently turn that into 120s. With the
    // fix, passing `undefined` must NOT schedule any setTimeout, so even advancing
    // fake time well past any prior default never flips `expired()`.
    const budget = createTurnBudget(undefined, undefined)
    try {
      mock.timers.enable({ apis: ['setTimeout'] })
      // Advance far beyond the old 120s default — if a timer had been armed this
      // would abort; with the fix (no default) nothing is scheduled and it stays live.
      mock.timers.tick(120_000)
      assert.equal(budget.expired(), false, 'unlimited budget must never expire')
      assert.equal(budget.signal.aborted, false)
      // Even way beyond — there is genuinely no timer.
      mock.timers.tick(10 * 60 * 60 * 1000)
      assert.equal(budget.expired(), false)
    } finally {
      mock.timers.reset()
      budget.dispose()
    }
  })

  test('a positive budget arms a timer that flips expired() when it fires', () => {
    // Enable fake timers BEFORE creating the budget so the setTimeout it arms is a
    // mock timer we can fast-forward.
    mock.timers.enable({ apis: ['setTimeout'] })
    const budget = createTurnBudget(undefined, 10_000)
    try {
      assert.equal(budget.expired(), false)
      mock.timers.tick(9_999)
      assert.equal(budget.expired(), false)
      mock.timers.tick(1)
      assert.equal(budget.expired(), true, 'budget timer fires at its deadline')
      assert.equal(budget.signal.aborted, true)
    } finally {
      budget.dispose()
      mock.timers.reset()
    }
  })
})
