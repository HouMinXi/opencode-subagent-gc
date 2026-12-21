import { Worker } from 'node:worker_threads'
import { verify, type Identity } from './identity.ts'
import type { Page, Request, RecordItem } from './reader.ts'
import { summarize, type Query, type Result } from './rpc.ts'

export const events = [
  'created',
  'deleted',
  'moved',
  'forked',
  'metadata.updated',
  'archived',
  'unarchived',
  'renamed',
  'message.content.updated',
  'model.selected',
  'agent.selected',
  'permissions',
  'execution.started',
  'execution.succeeded',
  'execution.failed',
  'execution.interrupted',
  'retry.scheduled',
  'inbox.enqueued',
  'inbox.delivered',
  'inbox.cancelled',
  'inbox.delivery.changed',
  'synthetic',
  'revert.staged',
  'revert.cleared',
  'revert.committed',
  'compaction.started',
  'compaction.ended',
  'compaction.failed',
].map((name) => 'session.' + name)
export type Change = {
  type: string
  location?: { directory: string }
  data: { sessionID?: string; parentID?: string }
}
type Timer = ReturnType<typeof setTimeout>
type Scan = {
  startedAt: number
  deadline: number
  full: boolean
  after: string | null
  records: Map<string, RecordItem>
  generation?: string
}
type Flight = { scope: Scope; scan: Scan; request: Request; timer: Timer }
const offline = { status: 'unavailable', reason: 'offline' } as const

// One flight at a time. A scope rejoins at the tail after every batch.
export class Pool {
  scopes = new Set<Scope>()
  private ready = new Set<Scope>()
  private flight?: Flight
  private worker?: Worker
  private base?: Identity
  private stopping?: Promise<void>
  constructor(private start = () => new Worker(new URL('./worker.ts', import.meta.url))) {}

  check() {
    if (this.stopping) return false
    try {
      if (this.base) verify(this.base)
      return true
    } catch {
      void this.stop()
      return false
    }
  }

  enqueue(scope: Scope) {
    this.ready.add(scope)
    this.pump()
  }

  private pump() {
    if (this.stopping || this.flight) return
    for (const scope of this.ready) {
      this.ready.delete(scope)
      const scan = scope.scan
      if (!scan) continue
      if (performance.now() >= scan.deadline) {
        scope.invalidate()
        continue
      }
      try {
        if (!this.worker) {
          const worker = (this.worker = this.start())
          worker.on('message', (msg: { page: Page; base: Identity } | null) => {
            if (this.worker !== worker || this.stopping) return
            const task = this.flight
            if (!msg || !task || performance.now() >= task.scan.deadline) return void this.stop()
            clearTimeout(task.timer)
            this.flight = undefined
            this.base = msg.base
            if (!this.check()) return
            task.scope.accept(task, msg.page)
            this.pump()
          })
          worker.on('error', () => {
            if (this.worker === worker) void this.stop()
          })
          worker.once('exit', () => {
            if (this.worker !== worker) return
            this.worker = undefined
            if (!this.stopping) this.reset()
            this.stopping = undefined
          })
        }
        const request = scope.request(scan)
        const timer = setTimeout(() => void this.stop(), Math.ceil(scan.deadline - performance.now()))
        this.flight = { scope, scan, request, timer }
        this.worker.postMessage(request)
      } catch {
        void this.stop()
      }
      break
    }
  }

  expire(scope: Scope, scan: Scan) {
    if (this.flight?.scan === scan) void this.stop()
    else if (scope.scan === scan) scope.invalidate()
  }

  release(scope: Scope) {
    this.ready.delete(scope)
    this.scopes.delete(scope)
    if (!this.scopes.size) return this.stop()
  }

  private reset() {
    if (this.flight) clearTimeout(this.flight.timer)
    this.flight = undefined
    this.base = undefined
    this.ready.clear()
    for (const scope of this.scopes) scope.invalidate()
  }

  private stop() {
    if (this.stopping) return this.stopping
    this.reset()
    const worker = this.worker
    if (!worker) return
    // The exit listener alone releases quarantine. A resolved wait is not proof of exit.
    this.stopping = new Promise<void>((resolve) => {
      const force = setTimeout(() => void worker.terminate().catch(() => {}), 1000)
      const limit = setTimeout(resolve, 2000)
      worker.once('exit', () => {
        clearTimeout(force)
        clearTimeout(limit)
        resolve()
      })
      try {
        worker.postMessage(null)
      } catch {
        /* exit or bounded termination */
      }
    })
    return this.stopping
  }
}

export class Scope {
  estimate = new Map<string, RecordItem>()
  scan?: Scan
  private dirty = new Set<string>()
  private snapshot?: Extract<Result, { status: 'ok' }>
  private deadline?: Timer
  private wake?: Timer
  private closed = false
  private available = false
  constructor(
    readonly directory: string,
    private pool: Pool,
  ) {
    pool.scopes.add(this)
  }

  invalidate() {
    clearTimeout(this.deadline)
    clearTimeout(this.wake)
    this.available = false
    this.dirty.clear()
    this.scan = undefined
    this.snapshot = undefined
    this.estimate.clear()
  }
  async dispose() {
    this.closed = true
    this.invalidate()
    await this.pool.release(this)
  }

  refresh(user = false) {
    if (this.closed || !this.pool.check()) return
    this.available = true
    if (user) this.snapshot = undefined
    if (this.scan) {
      this.scan.full = true
      this.scan.after = null
      this.scan.records = new Map()
      this.scan.startedAt = Date.now()
      if (user) this.scan.generation = crypto.randomUUID()
      this.restart = true
    } else this.begin(true, user)
  }

  // A refresh can supersede the batch currently running without resetting its budget.
  private restart = false
  private begin(full: boolean, user = false) {
    clearTimeout(this.wake)
    const scan: Scan = {
      startedAt: Date.now(),
      deadline: performance.now() + 10_000,
      full,
      after: null,
      records: full ? new Map() : new Map(this.estimate),
      generation: user ? crypto.randomUUID() : undefined,
    }
    this.scan = scan
    this.deadline = setTimeout(() => this.pool.expire(this, scan), 10_000)
    this.pool.enqueue(this)
  }
  request(scan: Scan): Request {
    this.restart = false
    const request: Request = { directory: this.directory, after: scan.after }
    if (!scan.full) {
      request.ids = [...this.dirty].slice(0, 100)
      for (const id of request.ids) this.dirty.delete(id)
    }
    return request
  }

  event(e: Change) {
    if (!this.available || !events.includes(e.type)) return
    const id = e.data.sessionID
    const structural = ['session.created', 'session.deleted', 'session.moved', 'session.forked'].includes(
      e.type,
    )
    if (!id || structural) {
      if (
        id &&
        e.type === 'session.created' &&
        e.location &&
        e.location.directory !== this.directory &&
        !this.estimate.has(e.data.parentID ?? '') &&
        !this.scan
      )
        return
      // Membership and reverse fork links can change in another directory.
      if (id) this.dirty.add(id)
      if (this.dirty.size > 1000) return this.invalidate()
      this.refresh()
      return
    }
    if (e.location && e.location.directory !== this.directory && !this.estimate.has(id)) return
    this.dirty.add(id)
    for (const records of [this.estimate, this.scan?.records]) {
      if (!records) continue
      const row = records.get(id)
      if (row?.parent) this.dirty.add(row.parent)
      if (row?.fork) this.dirty.add(row.fork)
      for (const child of records.values()) if (child.parent === id) this.dirty.add(child.childID)
    }
    if (this.dirty.size > 1000) return this.invalidate()
    if (!this.scan) this.begin(false)
  }

  accept({ scan, request }: Flight, page: Page) {
    if (this.scan !== scan) return
    if (this.restart) return this.pool.enqueue(this)
    for (const id of request.ids ?? []) scan.records.delete(id)
    for (const item of page.items) {
      scan.records.set(item.childID, item)
      if (this.dirty.has(item.parent)) this.dirty.add(item.childID)
    }
    if (this.dirty.size > 1000) return this.invalidate()
    scan.after = page.next
    scan.full = page.next !== null
    if (scan.full || this.dirty.size) return this.pool.enqueue(this)
    const records = scan.records
    if (scan.generation) {
      const items = [...records.values()]
        .sort((a, b) => (a.childID < b.childID ? -1 : 1))
        .map(({ childID, observedAt, dueAt, reason, decision }) => ({
          childID,
          observedAt,
          dueAt,
          reason,
          decision,
        }))
      this.snapshot = {
        status: 'ok',
        generation: scan.generation,
        startedAt: scan.startedAt,
        finishedAt: Date.now(),
        total: items.length,
        counts: summarize(items),
        items,
        nextOffset: null,
      }
    }
    if (performance.now() >= scan.deadline) return this.invalidate()
    this.estimate = records
    this.scan = undefined
    clearTimeout(this.deadline)
    this.arm()
  }

  private arm() {
    let due = Infinity
    for (const row of this.estimate.values())
      if (row.decision === 'wait' && row.dueAt !== null) due = Math.min(due, row.dueAt)
    if (!Number.isFinite(due)) return
    this.wake = setTimeout(
      () => {
        if (this.closed || !this.available || this.scan) return
        const now = Date.now()
        for (const row of this.estimate.values())
          if (row.decision === 'wait' && row.dueAt !== null && row.dueAt <= now) this.dirty.add(row.childID)
        if (this.dirty.size > 1000) return this.invalidate()
        if (this.dirty.size) this.begin(false)
        else this.arm()
      },
      Math.min(2147483647, Math.max(0, due - Date.now())),
    )
  }

  query(q: Query): Result {
    if (this.closed || !this.pool.check()) return offline
    if (this.scan && performance.now() >= this.scan.deadline) {
      this.pool.expire(this, this.scan)
      return offline
    }
    if (q.generation === undefined && !this.scan?.generation) this.refresh(true)
    if (!this.available) return offline
    const generation = this.scan?.generation ?? this.snapshot?.generation
    if (!generation || (q.generation !== undefined && generation !== q.generation))
      return { status: 'unavailable', reason: 'stale' }
    const offset = q.offset ?? 0
    const s = this.snapshot
    if (offset % 100 || (offset && offset >= (s?.total ?? 0)))
      return { status: 'unavailable', reason: 'offset' }
    if (!s) return { status: 'scanning', generation }
    return structuredClone({
      ...s,
      items: s.items.slice(offset, offset + 100),
      nextOffset: offset + 100 < s.total ? offset + 100 : null,
    })
  }
}
