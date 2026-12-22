import type { Stats } from './execution.ts'

export const regularMs = 300_000
export const fastMs = 120_000
export const protectMs = 600_000
export const lagLimitMs = 50

type Last = NonNullable<Stats['last']>

function invalid(value: number): boolean {
  return !Number.isFinite(value) || value < 0
}

export function nextDelay(batch: Last, lagMs: number): number {
  const { elapsedMs, summary } = batch
  if (
    invalid(elapsedMs) ||
    elapsedMs >= 1000 ||
    invalid(lagMs) ||
    lagMs >= lagLimitMs ||
    summary.state === 'stopped' ||
    summary.state === 'blocked'
  )
    return protectMs
  if (
    summary.mode === 'auto' &&
    summary.state === 'idle' &&
    summary.reason === 'none' &&
    summary.more &&
    summary.sent === 5 &&
    summary.confirmed === 5 &&
    summary.unknown === 0 &&
    batch.backlog === true &&
    batch.ownership === 0 &&
    batch.changed === 0
  )
    return fastMs
  return regularMs
}

export function autoWait(lastEnd: number | undefined, now: number, fast: boolean): number {
  const interval = fast ? fastMs : regularMs
  if (lastEnd === undefined) return 0
  if (!Number.isFinite(lastEnd) || !Number.isFinite(now) || lastEnd < 0 || now < 0) return interval
  if (now < lastEnd) return interval
  return Math.max(0, Math.ceil(lastEnd + interval - now))
}
