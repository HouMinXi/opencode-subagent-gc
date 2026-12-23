import { Worker } from 'node:worker_threads'
import { autoWait, fastMs, lagLimitMs, nextDelay, protectMs, regularMs } from './cadence.ts'
import { capture, verify, type Identity } from './identity.ts'
import { hasPending, readPermit, reserve } from './permit.ts'
import type { Check } from './recycle-worker.ts'
import type { HistoryMetrics } from './reader.ts'
import { emptyMetrics, sweep, type BatchMetrics, type Mode, type Summary } from './sweep.ts'

type Counters = { batches: number; sent: number; confirmed: number }
type ProcessTotals = Counters & { epoch: string }

// Share completed counts, never the executor's scheduling inputs or a session ID.
const totalsKey = Symbol.for('opencode-subagent-gc.totals.v1')
const totals = ((globalThis as typeof globalThis & { [totalsKey]?: Map<string, ProcessTotals> })[
  totalsKey
] ??= new Map<string, ProcessTotals>())

function accumulate(counts: Counters, summary: Summary) {
  counts.batches++
  counts.sent += summary.sent
  counts.confirmed += summary.confirmed
}

function record(directory: string, summary: Summary) {
  const counts = totals.get(directory) ?? { epoch: crypto.randomUUID(), batches: 0, sent: 0, confirmed: 0 }
  accumulate(counts, summary)
  totals.delete(directory)
  totals.set(directory, counts)
  if (totals.size > 64) totals.delete(totals.keys().next().value!)
}

export type Stats = Counters & {
  process: ProcessTotals | null
  last: (BatchMetrics & HistoryMetrics & { elapsedMs: number; summary: Summary }) | null
}

export interface Sessions {
  get(input: { sessionID: string }): Promise<{
    id: string
    parentID?: string
    projectID: string
    location: { directory: string; workspaceID?: string }
  }>
  remove(input: { sessionID: string }): Promise<void>
}

// A new worker for each sweep pins one database for the whole operation. It
// handles only reads, with exactly one request outstanding at any time.
function checks(directory: string, history: HistoryMetrics) {
  const base = capture()
  const worker = new Worker(new URL('./recycle-worker.ts', import.meta.url))
  let failed = false
  let receive: ((value: unknown) => void) | undefined
  let reject: ((error: Error) => void) | undefined
  const fail = () => {
    failed = true
    reject?.(Error('reader unavailable'))
    receive = reject = undefined
  }
  worker.on('error', fail).once('exit', fail)
  worker.on('message', (msg: { base: Identity; value: unknown; history: HistoryMetrics } | null) => {
    if (!msg || !receive) return fail()
    try {
      verify(base)
      verify(msg.base)
      history.historyRows = msg.history.historyRows
      history.historyBytes = msg.history.historyBytes
      receive(msg.value)
      receive = reject = undefined
    } catch {
      fail()
    }
  })
  return {
    check() {
      if (failed) throw Error('reader stopped')
      verify(base)
    },
    call<T>(request: Check) {
      return new Promise<T>((resolve, denied) => {
        if (failed || receive) throw Error('reader unavailable')
        receive = (value) => resolve(value as T)
        reject = denied
        worker.postMessage({ directory, request })
      })
    },
    close() {
      const timer = setTimeout(() => void worker.terminate().catch(() => {}), 1000)
      worker.once('exit', () => clearTimeout(timer))
      try {
        worker.postMessage(null)
      } catch {
        fail()
      }
    },
  }
}

const key = Symbol.for('opencode-subagent-gc.executing.v1')
type SharedLock = { held: boolean; lastEnd?: number }
const lock: SharedLock = ((globalThis as typeof globalThis & { [key]?: SharedLock })[key] ??= { held: false })
const clock = {
  now: () => performance.now(),
  arm(ms: number, fire: () => Promise<void>) {
    // Leave room for millisecond rounding; an early callback cannot run a sweep.
    const timer = setTimeout(fire, ms + 1)
    timer.unref()
    return () => clearTimeout(timer)
  },
}
function blank(mode: Summary['mode'], state: Summary['state'], reason: Summary['reason']): Summary {
  return { mode, state, reason, examined: 0, skipped: 0, sent: 0, confirmed: 0, unknown: 0, more: false }
}

export function executor(
  directory: string,
  sessions: Sessions | undefined,
  enabled: () => boolean,
  time = clock,
) {
  const cursor: Record<Mode, string | null> = { auto: null, maintenance: null }
  let last: Summary | undefined
  let disarm: (() => void) | undefined
  let closed = false
  let revision = 0
  let active = false
  const stats: Omit<Stats, 'process'> = { batches: 0, sent: 0, confirmed: 0, last: null }
  const permit = () => (!closed && sessions && enabled() ? readPermit(directory) : undefined)

  async function run(
    mode: Mode,
    signal?: AbortSignal,
    expectedStamp?: string,
  ): Promise<Summary | { state: 'busy' }> {
    if (lock.held) return { state: 'busy' }
    const auth = permit()
    if (
      !sessions ||
      !auth ||
      auth.mode !== mode ||
      (expectedStamp !== undefined && auth.stamp !== expectedStamp)
    )
      return blank(auth?.mode ?? 'preview', 'disabled', 'permission')
    if (hasPending()) return blank(mode, 'blocked', 'pending')
    const generation = revision
    const allowed = () => !signal?.aborted && generation === revision && permit()?.stamp === auth.stamp
    const metrics = emptyMetrics()
    const history = { historyRows: 0, historyBytes: 0 }
    const started = time.now()
    lock.held = active = true
    let reader: ReturnType<typeof checks> | undefined
    last = blank(mode, 'running', 'none')
    try {
      const worker = (reader = checks(directory, history))
      const result = await sweep(
        mode,
        cursor[mode],
        {
          allowed,
          pending: hasPending,
          quiet: () => worker.call({ op: 'quiet' }),
          page: (after) => worker.call({ op: 'page', after }),
          async belongs(c) {
            const row = await sessions.get({ sessionID: c.childID })
            return (
              row.id === c.childID &&
              row.parentID === c.parent &&
              row.projectID === c.projectID &&
              row.location.directory === directory &&
              row.location.workspaceID == null
            )
          },
          reserve: ({ childID, parent, noticeSeq }) =>
            reserve({ childID, parent, noticeSeq, preparedAt: Date.now() }),
          recheck: (candidate) =>
            worker.call({ op: 'recheck', candidate, maintenance: mode === 'maintenance' }),
          remove(c) {
            worker.check()
            if (!allowed()) throw Error('permission changed')
            return sessions.remove({ sessionID: c.childID })
          },
          confirmed: (candidate) => worker.call({ op: 'confirmed', candidate }),
        },
        (s) => {
          last = { ...s }
        },
        { metrics, now: () => time.now() },
      )
      cursor[mode] = result.after
      last = result.summary
    } catch {
      last = {
        ...last,
        more: true,
        ...(hasPending()
          ? { state: 'blocked' as const, reason: 'pending' as const }
          : { state: 'stopped' as const, reason: 'check' as const }),
      }
    } finally {
      if (mode === 'auto') lock.lastEnd = time.now()
      lock.held = active = false
      reader?.close()
    }
    record(directory, last)
    accumulate(stats, last)
    stats.last = { ...metrics, ...history, elapsedMs: Math.round(time.now() - started), summary: last }
    return { ...last }
  }
  // Never carry a shorter delay across a permission change, disconnect, move or
  // another executor's batch. A callback is one opportunity, not a saved quota.
  function schedule(delay = regularMs, fastStamp?: string) {
    if (closed || !sessions || disarm) return
    const due = time.now() + delay
    const generation = revision
    const previous = lock.lastEnd
    const cancel = time.arm(delay, async () => {
      if (closed || disarm !== cancel) return
      let next = regularMs
      let stamp: string | undefined
      try {
        const auth = permit()
        if (!auth || auth.mode !== 'auto' || lock.held) return
        const fast = fastStamp !== undefined
        if (
          fast &&
          (!auth.adaptive || auth.stamp !== fastStamp || generation !== revision || previous !== lock.lastEnd)
        )
          return
        const now = time.now()
        const lag = now - due
        // Late delivery is a pressure signal, not permission to catch up.
        if (fast && lag >= lagLimitMs) {
          next = protectMs
          return
        }
        if (!Number.isFinite(lag) || lag < 0 || autoWait(lock.lastEnd, now, fast) > 0) return
        const before = stats.batches
        const result = await run('auto', undefined, auth.stamp)
        if (!auth.adaptive || result.state === 'busy' || generation !== revision) return
        if (result.state === 'blocked') next = protectMs
        else if (stats.batches !== before && stats.last && permit()?.stamp === auth.stamp) {
          next = nextDelay(stats.last, lag)
          if (next === fastMs) stamp = auth.stamp
        }
      } finally {
        disarm = undefined
        schedule(next, stamp)
      }
    })
    disarm = cancel
  }
  return {
    schedule: () => schedule(),
    run: (mode: 'maintenance', signal?: AbortSignal) => run(mode, signal),
    stats: (): Stats =>
      structuredClone({ ...stats, process: sessions ? (totals.get(directory) ?? null) : null }),
    cancel() {
      revision++
    },
    close() {
      closed = true
      disarm?.()
      disarm = undefined
    },
    status(): Summary {
      const mode = permit()?.mode ?? 'preview'
      if (active && last) return { ...last, mode }
      if (hasPending())
        return { ...(last ?? blank(mode, 'blocked', 'pending')), mode, state: 'blocked', reason: 'pending' }
      return last ? { ...last, mode } : blank(mode, 'idle', 'none')
    },
  }
}
