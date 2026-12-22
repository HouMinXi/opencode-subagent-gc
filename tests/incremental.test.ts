import { expect, test } from 'bun:test'
import { Worker } from 'node:worker_threads'
import { Pool, Scope } from '../src/runtime.ts'
import type { Page, Request } from '../src/reader.ts'
import { delivery, fixture } from './fixture.ts'

const directory = '/lab/work'
function track(onPage?: (page: Page) => void) {
  const requests: Request[] = []
  let rows = 0
  const pool = new Pool(() => {
    const worker = new Worker(new URL('../src/worker.ts', import.meta.url))
    const send = worker.postMessage.bind(worker)
    worker.postMessage = (message: Request | null) => {
      if (message) requests.push(message)
      send(message)
    }
    worker.on('message', (msg: { page: Page } | null) => {
      if (msg) {
        rows += msg.page.items.length
        onPage?.(msg.page)
      }
    })
    return worker
  })
  const scope = new Scope(directory, pool)
  function emit(type: string, sessionID: string, parentID?: string) {
    scope.event({ type: 'session.' + type, data: { sessionID, parentID }, location: { directory } })
  }
  async function settle() {
    const end = performance.now() + 5000
    while (scope.scan) {
      if (performance.now() >= end) throw Error('scan did not settle')
      await Bun.sleep(2)
    }
  }
  return { scope, requests, emit, settle, rows: () => rows }
}

test('a burst of 50 deletes issues a single full refresh', async () => {
  const db = fixture()
  const { scope, requests, emit, settle } = track()
  try {
    scope.refresh()
    await settle()
    requests.length = 0
    db.exec("delete from session_v2 where id='c'")
    for (let i = 0; i < 50; i++) emit('deleted', i === 0 ? 'c' : 'other' + i)
    await Bun.sleep(140)
    await settle()
    expect(scope.estimate.has('c')).toBeFalse()
    expect(requests.filter((r) => !r.ids && r.after === null)).toHaveLength(1)
  } finally {
    await scope.dispose()
    db.close()
  }
})

test('child creation checks the new leaf and its parent, not historical siblings', async () => {
  const db = fixture()
  const { scope, requests, emit, settle } = track()
  try {
    db.exec("insert into session_v2(id,parent_id) values('sibling','p')")
    scope.refresh()
    await settle()
    expect(scope.estimate.get('c')?.decision).toBe('candidate')
    requests.length = 0
    db.exec("insert into session_v2(id,parent_id) values('leaf','c')")
    emit('created', 'leaf', 'c')
    emit('execution.started', 'leaf')
    emit('execution.started', 'leaf')
    await settle()
    expect(scope.estimate.get('c')?.reason).toBe('relation')
    expect(scope.estimate.get('leaf')?.reason).toBe('terminal')
    expect(requests.map((r) => r.ids)).toEqual([['c', 'leaf']])
  } finally {
    await scope.dispose()
    db.close()
  }
})

test('child created while the parent is first read revokes its in-flight candidacy', async () => {
  const db = fixture()
  let injected = false
  const { scope, emit, settle } = track((page) => {
    if (injected || !page.items.some((row) => row.childID === 'new')) return
    injected = true
    db.exec("insert into session_v2(id,parent_id) values('leaf','new')")
    emit('created', 'leaf', 'new')
  })
  try {
    scope.refresh()
    await settle()
    db.exec(`insert into session_v2(id,parent_id) values('new','p');
      insert into session_message values('new',1,'idle',200,'{"outcome":"failed"}')`)
    db.run("insert into session_message values('p',2,'synthetic',300,?)", [delivery('new')])
    emit('created', 'new', 'p')
    await settle()
    expect(injected).toBeTrue()
    expect(scope.estimate.get('new')?.reason).toBe('relation')
    expect(scope.estimate.get('leaf')?.reason).toBe('terminal')
  } finally {
    await scope.dispose()
    db.close()
  }
})

test('delivery during a read revisits earlier children but not another family', async () => {
  const db = fixture()
  let inject = false
  const { scope, requests, emit, settle } = track(() => {
    if (!inject) return
    inject = false
    db.exec('delete from session_inbox')
    emit('inbox.delivered', 'p')
  })
  try {
    db.exec("insert into session_v2(id,parent_id) values('outside','other'),('other',null)")
    scope.refresh()
    await settle()
    requests.length = 0
    db.run("insert into session_inbox values('p','synthetic',?)", [delivery('c')])
    inject = true
    emit('inbox.enqueued', 'p')
    await settle()
    expect(inject).toBeFalse()
    expect(requests.map((r) => r.ids)).toEqual([['c'], ['c']])
    expect(scope.estimate.get('c')?.decision).toBe('candidate')
  } finally {
    await scope.dispose()
    db.close()
  }
})

test('reports arriving during each page are coalesced into a bounded follow-up', async () => {
  const db = fixture()
  let remaining = 4
  let inject = false
  const arrivals: number[] = []
  const { scope, requests, emit, settle, rows } = track(() => {
    if (inject) arrivals.push(performance.now())
    if (!inject || !remaining) return
    if (--remaining === 0) db.run("insert into session_inbox values('p','synthetic',?)", [delivery('c')])
    emit('inbox.enqueued', 'p')
  })
  try {
    db.transaction(() => {
      for (let i = 0; i < 399; i++) db.run("insert into session_v2(id,parent_id) values(?,'p')", ['z' + i])
    })()
    scope.refresh()
    await settle()
    const before = rows()
    requests.length = 0
    inject = true
    emit('inbox.delivered', 'p')
    await settle()
    expect(remaining).toBe(0)
    expect(scope.estimate.get('c')?.reason).toBe('busy')
    expect(rows() - before).toBeLessThanOrEqual(800)
    expect(requests.length).toBeLessThanOrEqual(8)
    expect(requests[4].ids).toContain('c')
    expect(arrivals[4] - arrivals[3]).toBeGreaterThanOrEqual(100)
  } finally {
    await scope.dispose()
    db.close()
  }
})

test('background changes while reading get their own budget, starting at arrival', async () => {
  const db = fixture()
  let before = 0,
    after = 0,
    nextDeadline = 0
  const { scope, emit, settle } = track(() => {
    if (!scope.scan?.remaining && before) nextDeadline = scope.scan!.deadline
    if (before || !scope.estimate.size) return
    before = performance.now()
    emit('inbox.delivered', 'p')
    after = performance.now()
  })
  try {
    scope.refresh()
    await settle()
    emit('inbox.enqueued', 'p')
    await settle()
    expect(before).toBeGreaterThan(0)
    expect(nextDeadline).toBeGreaterThanOrEqual(before + 10000)
    expect(nextDeadline).toBeLessThanOrEqual(after + 10000)
  } finally {
    await scope.dispose()
    db.close()
  }
})

test('manual read preempts the timer and invalidation cancels a pending batch', async () => {
  const db = fixture()
  const { scope, requests, emit, settle } = track()
  try {
    scope.refresh()
    await settle()
    requests.length = 0
    emit('inbox.delivered', 'p')
    expect(requests).toHaveLength(0)
    const first = scope.query({})
    expect(requests).toEqual([{ directory, after: null }])
    await settle()
    if (first.status !== 'scanning') throw Error('missing generation')
    const page = { generation: first.generation, offset: 0 }
    expect(scope.query(page)).toMatchObject({ status: 'ok', total: 1 })
    requests.length = 0
    emit('inbox.delivered', 'p')
    const pending = scope['flush']
    expect(pending?.hasRef()).toBeTrue()
    scope.invalidate()
    expect(pending?.hasRef()).toBeFalse()
    await Bun.sleep(550)
    expect(requests).toHaveLength(0)
    expect(scope.query(page)).toEqual({ status: 'unavailable', reason: 'offline' })
  } finally {
    await scope.dispose()
    db.close()
  }
})

test('foreign creations during a full scan cannot overflow the local queue or hide an in-flight parent', async () => {
  const db = fixture()
  let injected = false
  const { scope, requests, settle } = track(() => {
    if (injected) return
    injected = true
    db.exec("insert into session_v2(id,parent_id,directory) values('remote','c','/other')")
    for (let i = 0; i <= 1000; i++) {
      scope.event({
        type: 'session.created',
        location: { directory: '/other' },
        data: { sessionID: i ? `foreign${i}` : 'remote', parentID: i ? `unknown${i}` : 'c' },
      })
    }
  })
  try {
    const first = scope.query({})
    if (first.status !== 'scanning') throw Error('missing generation')
    await settle()
    expect(injected).toBeTrue()
    expect(scope.query({ generation: first.generation, offset: 0 })).toMatchObject({
      status: 'ok',
      total: 1,
      items: [{ childID: 'c', reason: 'relation' }],
    })
    expect(requests.map((r) => r.ids)).toEqual([undefined, ['c']])
  } finally {
    await scope.dispose()
    db.close()
  }
})

test('creating a child in another directory invalidates its local parent only', async () => {
  const db = fixture()
  const { scope, requests, settle } = track()
  try {
    scope.refresh()
    await settle()
    requests.length = 0
    db.exec("insert into session_v2(id,parent_id,directory) values('remote','c','/other')")
    scope.event({
      type: 'session.created',
      location: { directory: '/other' },
      data: { sessionID: 'remote', parentID: 'c' },
    })
    await settle()
    expect(scope.estimate.size).toBe(1)
    expect(scope.estimate.get('c')?.reason).toBe('relation')
    expect(requests).toEqual([{ directory, after: null, ids: ['c'] }])
  } finally {
    await scope.dispose()
    db.close()
  }
})

for (const [n, stride] of [
  [100, 25],
  [500, 25],
  [1000, 25],
  [1000, 0],
]) {
  test(`continuous creation and parent delivery: ${n} children, stride ${stride}`, async () => {
    const db = fixture()
    const { scope, requests, rows, emit, settle } = track()
    try {
      db.exec(`delete from session_message; delete from session_v2 where id='c';
        create index children on session_v2(parent_id)`)
      scope.refresh()
      await settle()
      expect(requests.length).toBe(1)
      requests.length = 0
      const start = performance.now()
      const expected = new Map<string, string>()
      for (let i = 0; i < n; i++) {
        const id = `child${i}`
        const ok = i % 2 === 0
        const outcome = ok ? 'succeeded' : 'failed'
        db.run("insert into session_v2(id,parent_id,idle_outcome,time_updated) values(?,'p',?,?)", [
          id,
          outcome,
          Date.now(),
        ])
        emit('created', id, 'p')
        emit('execution.started', id)
        db.run("insert into session_message values(?,1,'idle',200,?)", [id, JSON.stringify({ outcome })])
        emit('execution.' + outcome, id)
        emit('inbox.enqueued', 'p')
        db.run("insert into session_message values('p',?,'synthetic',300,?)", [
          i + 1,
          delivery(id, ok ? 'completed' : 'error'),
        ])
        emit('inbox.delivered', 'p')
        emit('execution.succeeded', 'p')
        expected.set(id, ok ? 'wait/success' : 'candidate/failure')
        // Cross several short batching windows, not a single synchronous burst.
        if (stride && (i + 1) % stride === 0) await Bun.sleep(32)
      }
      await settle()
      expect(performance.now() - start).toBeLessThan(10_000)
      expect(process.resourceUsage().maxRSS).toBeLessThan(256 * 1024)
      console.log({
        n,
        rows: rows(),
        batches: requests.length,
        ms: Math.round(performance.now() - start),
        peakKiB: process.resourceUsage().maxRSS,
      })
      expect(scope.estimate.size).toBe(n)
      for (const [id, item] of scope.estimate)
        expect(expected.get(id)).toBe(item.decision + '/' + item.reason)
      expect(requests.every((r) => r.ids && r.ids.length <= 100)).toBeTrue()
      expect(rows()).toBeGreaterThanOrEqual(n)
      expect(rows()).toBeLessThanOrEqual(n * 3)
      requests.length = 0
      const first = scope.query({})
      if (first.status !== 'scanning') throw Error('missing user scan')
      await settle()
      expect(requests[0].ids).toBeUndefined()
      for (let offset = 0; offset < n; offset += 100) {
        const page = scope.query({ generation: first.generation, offset })
        if (page.status !== 'ok') throw Error('missing page')
        expect(page.total).toBe(n)
        for (const item of page.items) {
          expect(expected.get(item.childID)).toBe(item.decision + '/' + item.reason)
          expected.delete(item.childID)
        }
      }
      expect(expected.size).toBe(0)
    } finally {
      await scope.dispose()
      db.close()
    }
  }, 15000)
}
