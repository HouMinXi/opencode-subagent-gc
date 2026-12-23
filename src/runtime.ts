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
  children: Map<string, Set<string>>
  remaining: number
  flushBy: number
  followupAt?: number
  recheckUnseen?: boolean
  generation?: string
}
type Flight = { scope: Scope; scan: Scan; request: Request; timer: Timer }
const offline = { status: 'unavailable', reason: 'offline' } as const
const scanBudget = 10_000
const maxCoalesce = 2_000

// One flight at a time. A scope rejoins at the tail after every batch.
export class Pool {
  scopes = new Set<Scope>()
  private ready = new Set<Scope>()
  private flight?: Flight
  private worker?: Worker
  private base?: Identity
  private stopping?: Promise<void>
  constructor(
    private start = () => new Worker(new URL('./worker.ts', import.meta.url)),
    private onIdle?: () => void,
  ) {}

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
            if (!this.scopes.size) this.onIdle?.()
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
    if (!this.scopes.delete(scope) || this.scopes.size) return
    // A timed-out shutdown still owns this slot until the worker exits.
    if (this.worker) return this.stop()
    this.onIdle?.()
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
  private children = new Map<string, Set<string>>()
  private families = new Set<string>()
  private newParents = new Set<string>()
  scan?: Scan
  private dirty = new Set<string>()
  private snapshot?: Extract<Result, { status: 'ok' }>
  private deadline?: Timer
  private flush?: Timer
  private wake?: Timer
  private deleted?: Timer
  private closed = false
  private available = false
  constructor(
    readonly directory: string,
    private pool: Pool,
  ) {
    pool.scopes.add(this)
  }

  invalidate() {
    clearTimeout(this.deleted)
    this.deleted = undefined
    clearTimeout(this.deadline)
    clearTimeout(this.flush)
    this.flush = undefined
    clearTimeout(this.wake)
    this.available = false
    this.dirty.clear()
    this.families.clear()
    this.newParents.clear()
    this.children.clear()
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
    clearTimeout(this.deleted)
    this.deleted = undefined
    this.available = true
    if (user) this.snapshot = undefined
    if (this.scan) {
      this.scan.full = true
      this.scan.after = null
      this.scan.records = new Map()
      this.scan.children = new Map()
      this.scan.remaining = 0
      this.scan.followupAt = undefined
      this.scan.startedAt = Date.now()
      if (user) this.scan.generation = crypto.randomUUID()
      this.restart = true
      if (this.flush) {
        clearTimeout(this.flush)
        this.flush = undefined
        this.pool.enqueue(this)
      }
    } else this.begin(true, user)
  }

  // A refresh can supersede the batch currently running without resetting its budget.
  private restart = false
  private begin(full: boolean, user = false, queuedAt = performance.now()) {
    clearTimeout(this.wake)
    const scan: Scan = {
      startedAt: Date.now(),
      deadline: queuedAt + scanBudget,
      full,
      after: null,
      // Only full reads publish pages. Incremental work updates private estimates in place.
      records: full ? new Map() : this.estimate,
      children: full ? new Map() : this.children,
      remaining: 0,
      flushBy: queuedAt + maxCoalesce,
      generation: user ? crypto.randomUUID() : undefined,
    }
    this.scan = scan
    this.deadline = setTimeout(
      () => this.pool.expire(this, scan),
      Math.ceil(scan.deadline - performance.now()),
    )
    if (full) this.pool.enqueue(this)
    else this.schedule(scan)
  }

  private schedule(scan: Scan) {
    // Allow a burst of reports to settle, but never let a busy parent postpone reads indefinitely.
    clearTimeout(this.flush)
    const remaining = scan.flushBy - performance.now()
    const timer = setTimeout(
      () => {
        if (this.scan !== scan || this.flush !== timer) return
        this.flush = undefined
        this.pool.enqueue(this)
      },
      Math.max(0, Math.min(this.families.size ? 500 : 20, remaining)),
    )
    this.flush = timer
  }
  request(scan: Scan): Request {
    this.restart = false
    scan.recheckUnseen = false
    const request: Request = { directory: this.directory, after: scan.after }
    if (!scan.full) {
      if (!scan.remaining) {
        this.families.clear()
        this.newParents.clear()
        scan.remaining = this.dirty.size
      }
      // Select FIFO first. A late-sorting parent must not starve behind its requeued children.
      request.ids = []
      for (const id of this.dirty) {
        request.ids.push(id)
        this.dirty.delete(id)
        if (request.ids.length === 100 || request.ids.length === scan.remaining) break
      }
      scan.remaining -= request.ids.length
      request.ids.sort()
    }
    return request
  }

  event(e: Change) {
    if (!this.available || !events.includes(e.type)) return
    const { sessionID: id, parentID } = e.data
    const created = e.type === 'session.created'
    const structural = ['session.deleted', 'session.moved', 'session.forked'].includes(e.type)
    const records = this.scan?.records ?? this.estimate
    const known = (key: string) => this.estimate.has(key) || records.has(key)
    const foreign = e.location && e.location.directory !== this.directory
    if (id && !structural && foreign && !known(id)) {
      if (!created || !parentID) return
      // An unseen local parent can only have been missed in the current read.
      // Bound the fallback to that page, not the number of foreign events.
      if (!known(parentID)) {
        if (this.scan && !this.flush) this.scan.recheckUnseen = true
        return
      }
    }
    const family = id && (this.children.has(id) || this.scan?.children.has(id))
    if (e.type === 'session.deleted' && !this.scan?.generation) {
      // Concurrent deletion events may also release reverse fork links. One
      // background scan covers the burst. Never serve it as a fresh user scan.
      this.deleted ??= setTimeout(() => this.refresh(), 100)
      return
    }
    if (!id || structural || (created && (!parentID || family))) {
      // Membership and reverse fork links can change in another directory.
      if (id) this.dirty.add(id)
      if (this.dirty.size > 1000) return this.invalidate()
      this.refresh()
      return
    }
    // A root is not a preview row. Do not count it as a 1,001st child.
    if (created && parentID && !foreign) this.newParents.add(parentID)
    if (known(id) || (!foreign && (created || (!family && !this.newParents.has(id)) || this.scan?.full)))
      this.dirty.add(id)
    const markParent = (parent: string) => {
      if (known(parent) || this.scan?.full) this.dirty.add(parent)
    }
    if (created && parentID) markParent(parentID)
    for (const row of [this.estimate.get(id), records.get(id)]) {
      if (row?.parent) markParent(row.parent)
      if (row?.fork) this.dirty.add(row.fork)
    }
    if (family && !this.families.has(id)) {
      this.families.add(id)
      for (const index of [this.children, this.scan?.children]) {
        for (const child of index?.get(id) ?? []) {
          this.dirty.add(child)
          if (this.dirty.size > 1000) return this.invalidate()
        }
      }
    }
    if (this.dirty.size > 1000 || this.newParents.size > 1000) return this.invalidate()
    if (!this.scan) this.begin(false)
    else if (this.flush && family && performance.now() < this.scan.flushBy) this.schedule(this.scan)
    else if (!this.flush && this.scan.records === this.estimate) this.scan.followupAt ??= performance.now()
  }

  accept({ scan, request }: Flight, page: Page) {
    if (this.scan !== scan) return
    if (this.restart) return this.pool.enqueue(this)
    if (scan.recheckUnseen) {
      for (const item of page.items) {
        if (!this.estimate.has(item.childID) && !scan.records.has(item.childID)) this.dirty.add(item.childID)
      }
    }
    for (const id of request.ids ?? []) {
      const previous = scan.records.get(id)
      if (!previous) continue
      scan.records.delete(id)
      const siblings = scan.children.get(previous.parent)!
      siblings.delete(id)
      if (!siblings.size) scan.children.delete(previous.parent)
    }
    for (const item of page.items) {
      scan.records.set(item.childID, item)
      let siblings = scan.children.get(item.parent)
      if (!siblings) scan.children.set(item.parent, (siblings = new Set()))
      siblings.add(item.childID)
      // The new parent may itself have been in flight, not indexed at event time.
      if (this.newParents.has(item.childID)) this.dirty.add(item.childID)
      if (this.families.has(item.parent) || this.dirty.has(item.parent)) this.dirty.add(item.childID)
    }
    if (this.dirty.size > 1000) return this.invalidate()
    scan.after = page.next
    scan.full = page.next !== null
    if (scan.full || scan.remaining) return this.pool.enqueue(this)
    if (this.dirty.size) {
      // Only events arriving during a background read can start a new wave.
      // Manual scans and their rechecks always retain their original deadline.
      if (scan.followupAt === undefined) return this.pool.enqueue(this)
      if (performance.now() >= scan.deadline) return this.invalidate()
      clearTimeout(this.deadline)
      return this.begin(false, false, scan.followupAt)
    }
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
    this.children = scan.children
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
