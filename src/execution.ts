import { Worker } from 'node:worker_threads'
import { capture, verify, type Identity } from './identity.ts'
import { hasPending, readPermit, reserve } from './permit.ts'
import type { Check } from './recycle-worker.ts'
import { sweep, type Mode, type Summary } from './sweep.ts'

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
function checks(directory: string) {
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
  worker.on('message', (msg: { base: Identity; value: unknown } | null) => {
    if (!msg || !receive) return fail()
    try {
      verify(base)
      verify(msg.base)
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
const lock = ((globalThis as typeof globalThis & { [key]?: { held: boolean } })[key] ??= { held: false })
const interval = 300_000
function blank(mode: Summary['mode'], state: Summary['state'], reason: Summary['reason']): Summary {
  return { mode, state, reason, examined: 0, skipped: 0, sent: 0, confirmed: 0, unknown: 0, more: false }
}

export function executor(directory: string, sessions: Sessions | undefined, enabled: () => boolean) {
  const cursor: Record<Mode, string | null> = { auto: null, maintenance: null }
  let last: Summary | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let closed = false
  let revision = 0
  let active = false
  const permit = () => (!closed && sessions && enabled() ? readPermit(directory) : undefined)

  async function run(mode: Mode, signal?: AbortSignal): Promise<Summary | { state: 'busy' }> {
    if (lock.held) return { state: 'busy' }
    const auth = permit()
    if (!sessions || !auth || auth.mode !== mode)
      return blank(auth?.mode ?? 'preview', 'disabled', 'permission')
    if (hasPending()) return blank(mode, 'blocked', 'pending')
    const generation = revision
    const allowed = () => !signal?.aborted && generation === revision && permit()?.stamp === auth.stamp
    lock.held = active = true
    let reader: ReturnType<typeof checks> | undefined
    last = blank(mode, 'running', 'none')
    try {
      const worker = (reader = checks(directory))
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
      lock.held = active = false
      reader?.close()
    }
    return { ...last }
  }
  function schedule() {
    if (closed || !sessions) return
    timer = setTimeout(async () => {
      try {
        await run('auto')
      } finally {
        schedule()
      }
    }, interval)
    timer.unref()
  }
  return {
    schedule,
    run,
    cancel() {
      revision++
    },
    close() {
      closed = true
      clearTimeout(timer)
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
