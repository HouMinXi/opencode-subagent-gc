import { expect, test } from 'bun:test'
import type { Stats } from '../src/execution.ts'
import { autoWait, fastMs, nextDelay, protectMs, regularMs } from '../src/cadence.ts'

type Last = NonNullable<Stats['last']>

function batch(overrides: Partial<Last> = {}): Last {
  return {
    ancestorBusy: 0,
    noticeHolds: 0,
    historyRows: 0,
    historyBytes: 0,
    ineligible: 0,
    ownership: 0,
    changed: 0,
    pageMs: 1,
    recheckMs: 1,
    removeMs: 1,
    prepared: 5,
    backlog: true,
    elapsedMs: 10,
    summary: {
      state: 'idle',
      mode: 'auto',
      reason: 'none',
      examined: 5,
      skipped: 0,
      sent: 5,
      confirmed: 5,
      unknown: 0,
      more: true,
    },
    ...overrides,
  }
}

test('cadence constants', () => {
  expect(regularMs).toBe(300_000)
  expect(fastMs).toBe(120_000)
  expect(protectMs).toBe(600_000)
})

test('fast only for an exact clean full auto batch with backlog', () => {
  expect(nextDelay(batch(), 0)).toBe(fastMs)
  expect(nextDelay(batch(), 49)).toBe(fastMs)
  expect(nextDelay(batch({ elapsedMs: 999 }), 0)).toBe(fastMs)
  for (const patch of [
    { summary: { ...batch().summary, state: 'idle' as const, reason: 'permission' as const } },
    { summary: { ...batch().summary, state: 'idle' as const, reason: 'cancelled' as const } },
    { summary: { ...batch().summary, state: 'idle' as const, reason: 'pending' as const } },
    { summary: { ...batch().summary, state: 'disabled' as const } },
    { summary: { ...batch().summary, state: 'running' as const } },
    { summary: { ...batch().summary, mode: 'maintenance' as const } },
    { summary: { ...batch().summary, mode: 'preview' as const } },
    { summary: { ...batch().summary, sent: 4, confirmed: 4 } },
    { summary: { ...batch().summary, sent: 6, confirmed: 5 } },
    { summary: { ...batch().summary, sent: 5, confirmed: 4 } },
    { summary: { ...batch().summary, unknown: 1 } },
    { backlog: false },
    { summary: { ...batch().summary, more: false } },
    { ownership: 1 },
    { changed: 1 },
  ]) {
    expect(nextDelay(batch(patch), 0)).toBe(regularMs)
  }
})

test('overload, invalid signals and stopped or blocked batches protect', () => {
  for (const patch of [
    { elapsedMs: 1000 },
    { elapsedMs: 1001 },
    { elapsedMs: Number.NaN },
    { elapsedMs: Number.POSITIVE_INFINITY },
    { elapsedMs: -1 },
    { summary: { ...batch().summary, state: 'stopped' as const } },
    { summary: { ...batch().summary, state: 'blocked' as const } },
  ]) {
    expect(nextDelay(batch(patch), 0)).toBe(protectMs)
  }
  for (const lag of [50, 51, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
    expect(nextDelay(batch(), lag)).toBe(protectMs)
  }
  expect(nextDelay(batch({ elapsedMs: 1000 }), 50)).toBe(protectMs)
})

test('autoWait first run, rounding, rollback and no stored credit', () => {
  expect(autoWait(undefined, 0, true)).toBe(0)
  expect(autoWait(undefined, 123_456, false)).toBe(0)
  expect(autoWait(1000, 1000, true)).toBe(fastMs)
  expect(autoWait(1000, 1000, false)).toBe(regularMs)
  expect(autoWait(1000, 1000.4, true)).toBe(fastMs)
  expect(autoWait(1000, 1000.5, true)).toBe(fastMs)
  expect(autoWait(1000, 1000.5, false)).toBe(regularMs)
  expect(autoWait(1000, 1000.1, true)).toBe(fastMs)
  expect(autoWait(1000, 1000.1, false)).toBe(regularMs)
  expect(autoWait(1000, 121_000, true)).toBe(0)
  expect(autoWait(1000, 120_999.9, true)).toBe(1)
  expect(autoWait(1000, 300_999.1, false)).toBe(1)
  expect(autoWait(1000, 301_000, false)).toBe(0)
  const fractional = 1_020_000.07
  expect(autoWait(fractional, fractional + regularMs, false)).toBe(0)
  expect(autoWait(1000, 999, true)).toBe(fastMs)
  expect(autoWait(1000, 0, false)).toBe(regularMs)
  expect(autoWait(1000, 1000 + 10 * fastMs, true)).toBe(0)
  expect(autoWait(1000, 1000 + 10 * fastMs, false)).toBe(0)
  expect(autoWait(Number.NaN, 1000, true)).toBe(fastMs)
  expect(autoWait(1000, Number.NaN, true)).toBe(fastMs)
})

test('slow batch slows the next wait without catch-up burst', () => {
  const slow = batch({ elapsedMs: 1000 })
  const delay = nextDelay(slow, 0)
  expect(delay).toBe(protectMs)
  let lastEnd = 1000
  let now = lastEnd + delay
  expect(autoWait(lastEnd, now, false)).toBe(0)
  lastEnd = now
  expect(autoWait(lastEnd, now, false)).toBe(regularMs)
  expect(autoWait(lastEnd, now + regularMs - 1, false)).toBe(1)
  expect(autoWait(lastEnd, now + regularMs, false)).toBe(0)
  now = lastEnd + 10 * regularMs
  expect(autoWait(lastEnd, now, false)).toBe(0)
  lastEnd = now
  expect(autoWait(lastEnd, now, false)).toBe(regularMs)
})
