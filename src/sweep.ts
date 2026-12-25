import type { Candidate, PageRow } from './reader.ts'
import { validCandidate } from './policy.ts'
export type { Candidate } from './reader.ts'

export type Mode = 'auto' | 'maintenance'

export type Summary = {
  state: 'disabled' | 'idle' | 'running' | 'stopped' | 'blocked'
  mode: Mode | 'preview'
  reason:
    | 'permission'
    | 'none'
    | 'cancelled'
    | 'occupied'
    | 'deadline'
    | 'check'
    | 'pending'
    | 'config-override'
    | 'config-unsafe'
    | 'config-unreadable'
    | 'config-missing'
    | 'entry-missing'
    | 'host-version'
    | 'remote-workspace'
    | 'plugin-options'
    | 'directory'
  examined: number
  skipped: number
  sent: number
  confirmed: number
  unknown: number
  more: boolean
}

export type BatchMetrics = {
  noticeHolds: number
  ancestorBusy: number
  ineligible: number
  ownership: number
  changed: number
  pageMs: number
  recheckMs: number
  removeMs: number
  prepared: number
  backlog: boolean
}

export function emptyMetrics(): BatchMetrics {
  return {
    noticeHolds: 0,
    ancestorBusy: 0,
    ineligible: 0,
    ownership: 0,
    changed: 0,
    pageMs: 0,
    recheckMs: 0,
    removeMs: 0,
    prepared: 0,
    backlog: false,
  }
}

export type Ops = {
  allowed(): boolean
  pending(): boolean
  quiet(): Promise<boolean>
  page(after: string | null): Promise<PageRow[]>
  belongs(c: Candidate): Promise<boolean>
  reserve(c: Candidate): { verify(): void; clear(): void }
  recheck(c: Candidate): Promise<'ok' | 'skip' | 'occupied'>
  remove(c: Candidate): Promise<void>
  confirmed(c: Candidate): Promise<boolean>
}

export type Controls = {
  now?: () => number
  callTimeoutMs?: number
  deadlineMs?: number
  metrics?: BatchMetrics
}

class TimeoutError extends Error {}

const caps: Record<Mode, number> = { auto: 5, maintenance: 50 }
const pageLimit = 100
const scanLimit = 1_000
const defaultCallTimeout = 10_000
const defaultDeadline = 60_000

async function bounded<T>(fn: () => Promise<T> | T, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TimeoutError('timeout')), ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function timed<T>(
  now: () => number,
  metrics: BatchMetrics,
  key: 'pageMs' | 'recheckMs' | 'removeMs',
  fn: () => Promise<T>,
): Promise<T> {
  const started = now()
  try {
    return await fn()
  } finally {
    metrics[key] += Math.round(now() - started)
  }
}

function hasCandidate(row: PageRow): boolean {
  return (
    !!row &&
    !row.ancestorBusy &&
    !row.noticeHold &&
    !!row.candidate &&
    validCandidate(row.candidate) &&
    row.candidate.childID === row.childID
  )
}

function permitted(ops: Ops) {
  try {
    return ops.allowed()
  } catch {
    return false
  }
}

export async function sweep(
  mode: Mode,
  after: string | null,
  ops: Ops,
  progress: (s: Summary) => void,
  controls: Controls = {},
): Promise<{ summary: Summary; after: string | null }> {
  const now = controls.now ?? (() => performance.now())
  const callTimeout = controls.callTimeoutMs ?? defaultCallTimeout
  const deadlineMs = controls.deadlineMs ?? defaultDeadline
  const metrics = controls.metrics ?? emptyMetrics()
  const cap = caps[mode]
  const startedAt = now()
  let cursor = after
  let scanned = 0
  let previousID: string | null = null
  const summary: Summary = {
    state: 'running',
    mode,
    reason: 'none',
    examined: 0,
    skipped: 0,
    sent: 0,
    confirmed: 0,
    unknown: 0,
    more: true,
  }
  const emit = () => {
    try {
      progress({ ...summary })
    } catch {
      /* progress is advisory */
    }
  }
  const finish = (state: Summary['state'], reason: Summary['reason'], more: boolean, next: string | null) => {
    summary.state = state
    summary.reason = reason
    summary.more = more
    emit()
    return { summary: { ...summary }, after: next }
  }
  const stop = (reason: Exclude<Summary['reason'], 'none' | 'permission' | 'pending'>, more = true) =>
    finish('stopped', reason, more, cursor)
  const blocked = (more: boolean) => finish('blocked', 'pending', more, cursor)
  const idle = (more: boolean, next: string | null) => finish('idle', 'none', more, next)
  const expired = () => now() >= startedAt + deadlineMs
  const addSkipped = () => {
    summary.skipped++
    summary.examined++
    emit()
  }
  const addSent = () => {
    summary.sent++
    summary.examined++
    summary.unknown = summary.sent - summary.confirmed
    emit()
  }
  const addConfirmed = () => {
    summary.confirmed++
    summary.unknown = summary.sent - summary.confirmed
    emit()
  }
  const clear = (reserve: { clear(): void }) => {
    try {
      reserve.clear()
      return true
    } catch {
      return false
    }
  }

  emit()
  let pending: boolean
  try {
    pending = !!ops.pending()
  } catch {
    return blocked(false)
  }
  if (pending) return blocked(false)
  if (!permitted(ops)) return stop('cancelled')

  if (mode === 'maintenance') {
    let quiet: boolean
    try {
      if (expired()) return stop('deadline')
      quiet = await bounded(() => ops.quiet(), callTimeout)
    } catch (err) {
      return stop(err instanceof TimeoutError ? 'deadline' : 'check')
    }
    if (!quiet) return stop('occupied')
  }

  while (true) {
    if (!permitted(ops)) return stop('cancelled')
    if (expired()) return stop('deadline')
    let rows: PageRow[]
    try {
      rows = await timed(now, metrics, 'pageMs', () => bounded(() => ops.page(cursor), callTimeout))
    } catch (err) {
      return stop(err instanceof TimeoutError ? 'deadline' : 'check')
    }
    if (!Array.isArray(rows) || rows.length > pageLimit) return stop('check')
    if (!permitted(ops)) return stop('cancelled')
    if (expired()) return stop('deadline')
    if (rows.length === 0) return idle(false, null)

    for (let index = 0; index < rows.length; index++) {
      const row = rows[index]
      if (scanned >= scanLimit) return idle(true, cursor)
      if (!row || typeof row.childID !== 'string' || !row.childID) return stop('check')
      if (previousID === null) previousID = cursor
      if (previousID !== null && row.childID <= previousID) return stop('check')
      previousID = row.childID
      scanned++

      if (!row.candidate) {
        if (row.ancestorBusy === true) metrics.ancestorBusy++
        else {
          metrics.ineligible++
          if (row.noticeHold) metrics.noticeHolds++
        }
        addSkipped()
        cursor = row.childID
        if (scanned >= scanLimit) return idle(true, cursor)
        continue
      }
      const c = row.candidate
      if (!hasCandidate(row)) return stop('check')

      if (!permitted(ops)) return stop('cancelled')
      if (expired()) return stop('deadline')
      let belongs: boolean
      try {
        belongs = await bounded(() => ops.belongs(c), callTimeout)
      } catch (err) {
        return stop(err instanceof TimeoutError ? 'deadline' : 'check')
      }
      if (!belongs) {
        metrics.ownership++
        addSkipped()
        cursor = row.childID
        if (scanned >= scanLimit) return idle(true, cursor)
        continue
      }

      if (!permitted(ops)) return stop('cancelled')
      if (expired()) return stop('deadline')
      let reserve: { verify(): void; clear(): void }
      try {
        reserve = ops.reserve(c)
      } catch {
        return blocked(true)
      }
      metrics.prepared++
      try {
        reserve.verify()
      } catch {
        return blocked(true)
      }

      if (!permitted(ops)) {
        if (!clear(reserve)) return blocked(true)
        return stop('cancelled')
      }
      if (expired()) {
        if (!clear(reserve)) return blocked(true)
        return stop('deadline')
      }
      let recheck: 'ok' | 'skip' | 'occupied'
      try {
        recheck = await timed(now, metrics, 'recheckMs', () => bounded(() => ops.recheck(c), callTimeout))
      } catch (err) {
        if (!clear(reserve)) return blocked(true)
        return stop(err instanceof TimeoutError ? 'deadline' : 'check')
      }
      if (recheck === 'skip') {
        if (!clear(reserve)) return blocked(true)
        metrics.changed++
        addSkipped()
        cursor = row.childID
        if (scanned >= scanLimit) return idle(true, cursor)
        continue
      }
      if (recheck === 'occupied') {
        if (!clear(reserve)) return blocked(true)
        return stop('occupied')
      }
      if (recheck !== 'ok') {
        if (!clear(reserve)) return blocked(true)
        return stop('check')
      }

      if (!permitted(ops)) {
        if (!clear(reserve)) return blocked(true)
        return stop('cancelled')
      }
      if (expired()) {
        if (!clear(reserve)) return blocked(true)
        return stop('deadline')
      }
      try {
        reserve.verify()
      } catch {
        return blocked(true)
      }
      addSent()
      try {
        await timed(now, metrics, 'removeMs', () => bounded(() => ops.remove(c), callTimeout))
      } catch {
        return blocked(true)
      }
      let ok: boolean
      try {
        ok = await bounded(() => ops.confirmed(c), callTimeout)
      } catch {
        return blocked(true)
      }
      if (!ok) return blocked(true)
      addConfirmed()
      cursor = row.childID
      if (!clear(reserve)) return blocked(true)
      if (!permitted(ops)) return stop('cancelled')
      if (summary.sent >= cap) {
        if (mode === 'auto' && rows.slice(index + 1).some(hasCandidate)) metrics.backlog = true
        return idle(true, cursor)
      }
      if (scanned >= scanLimit) return idle(true, cursor)
    }
  }
}
