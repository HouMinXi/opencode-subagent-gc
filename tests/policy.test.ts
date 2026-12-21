import { expect, test } from 'bun:test'
import { decide } from '../src/policy.ts'

const childID = 'ses_abc'
const base = {
  childID,
  related: true,
  busy: false,
  busyAt: 100,
  idleAt: 200,
  updated: 201,
  outcome: 'succeeded',
  lastType: 'idle',
  lastOutcome: 'succeeded',
  lastAt: 200,
}
function notice(state = 'completed', at = 300) {
  return {
    state,
    at,
    line: `<background-result kind="subagent" sessionID="ses_abc" state="${state}" description="test">`,
  }
}
const due = 3_600_300
test('terminal x delivery including held cancellation', () => {
  for (const outcome of ['succeeded', 'failed', 'interrupted', 'unknown']) {
    for (const state of ['completed', 'error', 'cancelled', 'unknown']) {
      const actual = decide({ ...base, outcome, lastOutcome: outcome }, notice(state), due)
      const expected = new Map<string, 'success' | 'failure' | 'cancelled'>([
        ['succeeded/completed', 'success'],
        ['failed/error', 'failure'],
        ['interrupted/cancelled', 'cancelled'],
      ]).get(`${outcome}/${state}`)
      expect(actual.decision).toBe(expected ? 'candidate' : 'hold')
      expect(actual.reason).toBe(expected ?? 'invalid')
    }
  }
})
test('max time, exact boundary, invalid timestamps', () => {
  for (const updated of [201, 310]) {
    const deadline = Math.max(300, updated) + 3_600_000
    expect(decide({ ...base, updated }, notice(), deadline - 1)).toMatchObject({
      decision: 'wait',
      dueAt: deadline,
    })
    expect(decide({ ...base, updated }, notice(), deadline).decision).toBe('candidate')
  }
  for (const patch of [
    { busyAt: 201 },
    { idleAt: null },
    { lastAt: 202 },
    { updated: -1 },
    { updated: due + 1 },
    { lastType: 'user' },
    { lastOutcome: 'failed' },
    { busyAt: -1 },
    { updated: 1.1 },
  ]) {
    expect(decide({ ...base, ...patch }, notice(), due).decision).toBe('hold')
  }
  expect(
    decide({ ...base, updated: Number.MAX_SAFE_INTEGER }, notice(), Number.MAX_SAFE_INTEGER).decision,
  ).toBe('hold')
})
test('missing, old or inconsistent delivery cannot qualify', () => {
  const n = notice()
  for (const other of [
    undefined,
    notice('completed', 200),
    notice('completed', 199),
    notice('completed', due + 1),
    notice('running'),
    { ...n, state: 'error' },
    ...[
      '',
      n.line + '!',
      n.line.replace('abc', 'abd'),
      n.line.replace('subagent', 'other'),
      n.line.replace('completed', 'running'),
    ].map((line) => ({ ...n, line })),
  ]) {
    expect(decide(base, other, due).reason).toBe('notice')
  }
})
