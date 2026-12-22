export const reasons = [
  'relation',
  'busy',
  'terminal',
  'notice',
  'invalid',
  'success',
  'failure',
  'cancelled',
] as const
export const decisions = ['hold', 'wait', 'candidate'] as const
export type Item = {
  childID: string
  decision: (typeof decisions)[number]
  reason: (typeof reasons)[number]
  observedAt: number
  dueAt: number | null
}
export type Evidence = {
  childID: string
  related: boolean
  busy: boolean
  busyAt: number | null
  idleAt: number | null
  updated: number | null
  outcome: string | null
  lastType: string | null
  lastOutcome: string | null
  lastAt: number | null
}
export type Notice = { at: number; state: string; line: string }

const header =
  /^<background-result kind="subagent" sessionID="([^"\r\n]+)" state="([a-z]+)" description="[^"\r\n]*">$/

export function headerState(childID: string, line: string) {
  const match = header.exec(line)
  return match?.[1] === childID ? match[2] : undefined
}

export function matchesNotice(childID: string, notice: Notice) {
  const state = headerState(childID, notice.line)
  return state !== undefined && state === notice.state && state !== 'running'
}

export function decide(row: Evidence, notice: Notice | undefined, now: number): Item {
  const item = (
    reason: Item['reason'],
    decision: Item['decision'] = 'hold',
    dueAt: number | null = null,
  ): Item => ({ childID: row.childID, observedAt: now, decision, reason, dueAt })
  const valid = (t: number | null): t is number => t !== null && Number.isSafeInteger(t) && t >= 0 && t <= now
  if (!row.related) return item('relation')
  if (row.busy) return item('busy')
  if (
    row.lastType !== 'idle' ||
    !row.outcome ||
    row.outcome !== row.lastOutcome ||
    !valid(row.busyAt) ||
    !valid(row.idleAt) ||
    row.busyAt > row.idleAt ||
    row.lastAt !== row.idleAt
  )
    return item('terminal')
  if (!notice || !valid(notice.at) || notice.at <= row.idleAt || !matchesNotice(row.childID, notice))
    return item('notice')
  if (!valid(row.updated)) return item('invalid')
  if (row.outcome === 'failed' && notice.state === 'error') return item('failure', 'candidate')
  if (row.outcome === 'interrupted' && notice.state === 'cancelled') return item('cancelled', 'candidate')
  if (row.outcome !== 'succeeded' || notice.state !== 'completed') return item('invalid')
  const due = Math.max(notice.at, row.updated) + 3_600_000
  return Number.isSafeInteger(due) ? item('success', now >= due ? 'candidate' : 'wait', due) : item('invalid')
}
