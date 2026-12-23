import { expect, test } from 'bun:test'
import { emptyMetrics, sweep, type Candidate, type Ops, type Summary } from '../src/sweep.ts'

import type { PageRow as Row } from '../src/reader.ts'

const cand = (id: string): Candidate => ({
  childID: id,
  parent: 'p',
  projectID: 'proj',
  noticeSeq: 1,
  noticeAt: 300,
  noticeState: 'error',
  stamp: 's-' + id,
})

function makeOps(overrides: Partial<Ops> = {}) {
  const calls: string[] = []
  const run = async <T>(name: string, fn: () => Promise<T> | T): Promise<T> => {
    calls.push(name)
    return await fn()
  }
  const ops: Ops = {
    allowed: () => true,
    pending: () => false,
    quiet: () => run('quiet', () => true),
    page: (after) => run('page:' + String(after), () => [] as Row[]),
    belongs: (c) => run('belongs:' + c.childID, () => true),
    reserve: (c) => {
      calls.push('reserve:' + c.childID)
      return {
        verify: () => {
          calls.push('verify:' + c.childID)
        },
        clear: () => {
          calls.push('clear:' + c.childID)
        },
      }
    },
    recheck: (c) => run('recheck:' + c.childID, () => 'ok' as const),
    remove: (c) => run('remove:' + c.childID, () => {}),
    confirmed: (c) => run('confirmed:' + c.childID, () => true),
  }
  Object.assign(ops, overrides)
  return { ops, calls, run }
}

const controls = () => ({ callTimeoutMs: 1000, deadlineMs: 60_000 })

test('emptyMetrics returns independent zeroed batches', () => {
  const a = emptyMetrics()
  const b = emptyMetrics()
  expect(a).toEqual({
    ancestorBusy: 0,
    noticeHolds: 0,
    ineligible: 0,
    ownership: 0,
    changed: 0,
    pageMs: 0,
    recheckMs: 0,
    removeMs: 0,
    prepared: 0,
    backlog: false,
  })
  a.ineligible = 3
  expect(b.ineligible).toBe(0)
  expect(emptyMetrics()).not.toBe(a)
})

test('skip categories partition skipped and metrics fill the provided object in place', async () => {
  const h = makeOps()
  const rows: Row[] = [
    { childID: 'a', ancestorBusy: true },
    { childID: 'b', noticeHold: true },
    { childID: 'c', candidate: cand('c') },
    { childID: 'd', candidate: cand('d') },
    { childID: 'e', candidate: cand('e') },
  ]
  h.ops.page = async (after) => (after === null ? rows : [])
  h.ops.belongs = async (c) => c.childID !== 'c'
  h.ops.recheck = async (c) => (c.childID === 'd' ? 'skip' : 'ok')
  const metrics = emptyMetrics()
  const progress: Summary[] = []
  const result = await sweep('auto', null, h.ops, (s) => progress.push(s), { ...controls(), metrics })
  expect(result.summary).toMatchObject({
    state: 'idle',
    reason: 'none',
    examined: 5,
    skipped: 4,
    sent: 1,
    confirmed: 1,
    unknown: 0,
    more: false,
  })
  expect(result.after).toBeNull()
  expect(metrics).toMatchObject({
    ancestorBusy: 1,
    noticeHolds: 1,
    ineligible: 1,
    ownership: 1,
    changed: 1,
    prepared: 2,
    backlog: false,
  })
  expect(metrics.ancestorBusy + metrics.ineligible + metrics.ownership + metrics.changed).toBe(
    result.summary.skipped,
  )
  expect(h.calls).not.toContain('belongs:a')
  expect(h.calls).not.toContain('belongs:b')
  expect(h.calls).not.toContain('reserve:c')
  expect(h.calls).toContain('reserve:d')
  expect(h.calls).not.toContain('remove:d')
  expect(h.calls).toContain('reserve:e')
  expect(progress.at(-1)).toEqual(result.summary)
})

test('prepared counts credentials created before a later failure and not failed reserves', async () => {
  {
    const h = makeOps()
    h.ops.page = async () => [{ childID: 'c', candidate: cand('c') }]
    h.ops.reserve = () => ({
      verify: () => {
        throw Error('changed')
      },
      clear: () => {},
    })
    const metrics = emptyMetrics()
    const result = await sweep('auto', 'a', h.ops, () => {}, { ...controls(), metrics })
    expect(result.summary).toMatchObject({ state: 'blocked', reason: 'pending', examined: 0 })
    expect(result.after).toBe('a')
    expect(metrics.prepared).toBe(1)
  }
  {
    const h = makeOps()
    h.ops.page = async () => [{ childID: 'c', candidate: cand('c') }]
    h.ops.reserve = () => {
      throw Error('write failed')
    }
    const metrics = emptyMetrics()
    const result = await sweep('auto', 'a', h.ops, () => {}, { ...controls(), metrics })
    expect(result.summary).toMatchObject({ state: 'blocked', reason: 'pending', examined: 0 })
    expect(result.after).toBe('a')
    expect(metrics.prepared).toBe(0)
  }
})

test('timing fields are integer milliseconds and include timed-out calls', async () => {
  {
    const h = makeOps()
    h.ops.page = async (after) => {
      await Bun.sleep(12)
      return after === null ? [{ childID: 'c', candidate: cand('c') }] : []
    }
    h.ops.recheck = async () => {
      await Bun.sleep(8)
      return 'ok' as const
    }
    h.ops.remove = async () => {
      await Bun.sleep(8)
    }
    const metrics = emptyMetrics()
    await sweep('auto', null, h.ops, () => {}, { ...controls(), metrics })
    expect(Number.isInteger(metrics.pageMs)).toBeTrue()
    expect(Number.isInteger(metrics.recheckMs)).toBeTrue()
    expect(Number.isInteger(metrics.removeMs)).toBeTrue()
    expect(metrics.pageMs).toBeGreaterThanOrEqual(10)
    expect(metrics.recheckMs).toBeGreaterThanOrEqual(6)
    expect(metrics.removeMs).toBeGreaterThanOrEqual(6)
  }
  {
    const page = makeOps({ page: () => new Promise<Row[]>(() => {}) })
    const pm = emptyMetrics()
    const pr = await sweep('auto', 'a', page.ops, () => {}, {
      callTimeoutMs: 10,
      deadlineMs: 60_000,
      metrics: pm,
    })
    expect(pr.summary).toMatchObject({ state: 'stopped', reason: 'deadline' })
    expect(Number.isInteger(pm.pageMs)).toBeTrue()
    expect(pm.pageMs).toBeGreaterThanOrEqual(5)

    const recheck = makeOps({ recheck: () => new Promise<'ok'>(() => {}) })
    recheck.ops.page = async () => [{ childID: 'c', candidate: cand('c') }]
    const rm = emptyMetrics()
    const rr = await sweep('auto', 'a', recheck.ops, () => {}, {
      callTimeoutMs: 10,
      deadlineMs: 60_000,
      metrics: rm,
    })
    expect(rr.summary).toMatchObject({ state: 'stopped', reason: 'deadline' })
    expect(Number.isInteger(rm.recheckMs)).toBeTrue()
    expect(rm.recheckMs).toBeGreaterThanOrEqual(5)

    const remove = makeOps({ remove: () => new Promise<void>(() => {}) })
    remove.ops.page = async () => [{ childID: 'c', candidate: cand('c') }]
    const dm = emptyMetrics()
    const dr = await sweep('auto', 'a', remove.ops, () => {}, {
      callTimeoutMs: 10,
      deadlineMs: 60_000,
      metrics: dm,
    })
    expect(dr.summary).toMatchObject({ state: 'blocked', reason: 'pending' })
    expect(Number.isInteger(dm.removeMs)).toBeTrue()
    expect(dm.removeMs).toBeGreaterThanOrEqual(5)
  }
})

test('conflicting busy and candidate evidence never permits dispatch or acceleration', async () => {
  const h = makeOps()
  const bad = { childID: 'f', ancestorBusy: true, candidate: cand('f') }
  h.ops.page = (after) => h.run('page:' + String(after), () => (after ? [] : [bad]))
  const metrics = emptyMetrics()
  const result = await sweep('auto', null, h.ops, () => {}, { metrics })
  expect(result.summary).toMatchObject({ state: 'stopped', reason: 'check', sent: 0 })
  expect(h.calls).toEqual(['page:null'])
  h.ops.page = async () => [
    ...['a', 'b', 'c', 'd', 'e'].map((childID) => ({ childID, candidate: cand(childID) })),
    bad,
  ]
  await sweep('auto', null, h.ops, () => {}, { metrics })
  expect(metrics.backlog).toBeFalse()
  h.ops.page = async () => [{ childID: 'f', noticeHold: true, candidate: cand('f') }]
  expect((await sweep('auto', null, h.ops, () => {})).summary).toMatchObject({
    state: 'stopped',
    reason: 'check',
    sent: 0,
  })
})

test('auto cap sets backlog only for a valid candidate left on the same page', async () => {
  {
    const ids = ['c0', 'c1', 'c2', 'c3', 'c4', 'c5']
    const h = makeOps()
    h.ops.page = (after) =>
      h.run('page:' + String(after), () => ids.map((id) => ({ childID: id, candidate: cand(id) })))
    const metrics = emptyMetrics()
    const result = await sweep('auto', null, h.ops, () => {}, { ...controls(), metrics })
    expect(result.summary).toMatchObject({ state: 'idle', more: true, sent: 5 })
    expect(result.after).toBe('c4')
    expect(metrics.backlog).toBeTrue()
    expect(h.calls).not.toContain('belongs:c5')
    expect(h.calls).not.toContain('reserve:c5')
    expect(h.calls.filter((x) => x.startsWith('page:'))).toEqual(['page:null'])
  }
  {
    const ids = ['c0', 'c1', 'c2', 'c3', 'c4']
    const h = makeOps()
    h.ops.page = async () => ids.map((id) => ({ childID: id, candidate: cand(id) }))
    const metrics = emptyMetrics()
    const result = await sweep('auto', null, h.ops, () => {}, { ...controls(), metrics })
    expect(result.after).toBe('c4')
    expect(metrics.backlog).toBeFalse()
  }
  {
    const rows: Row[] = [
      ...['c0', 'c1', 'c2', 'c3', 'c4'].map((id) => ({ childID: id, candidate: cand(id) })),
      { childID: 'c5' },
      { childID: 'c6', ancestorBusy: true },
    ]
    const h = makeOps()
    h.ops.page = async () => rows
    const metrics = emptyMetrics()
    const result = await sweep('auto', null, h.ops, () => {}, { ...controls(), metrics })
    expect(result.after).toBe('c4')
    expect(metrics.backlog).toBeFalse()
  }
  {
    const rows: Row[] = [
      ...['c0', 'c1', 'c2', 'c3', 'c4'].map((id) => ({ childID: id, candidate: cand(id) })),
      { childID: 'c5', candidate: cand('other') },
    ]
    const h = makeOps()
    h.ops.page = async () => rows
    const metrics = emptyMetrics()
    const result = await sweep('auto', null, h.ops, () => {}, { ...controls(), metrics })
    expect(result.after).toBe('c4')
    expect(metrics.backlog).toBeFalse()
  }
})

test('backlog is not inferred from an unread next page or from maintenance cap', async () => {
  {
    const ids = ['c0', 'c1', 'c2', 'c3', 'c4', 'c5']
    const h = makeOps()
    h.ops.page = (after) =>
      h.run('page:' + String(after), () =>
        after === null
          ? ids.slice(0, 5).map((id) => ({ childID: id, candidate: cand(id) }))
          : after === 'c4'
            ? [{ childID: 'c5', candidate: cand('c5') }]
            : [],
      )
    const metrics = emptyMetrics()
    const result = await sweep('auto', null, h.ops, () => {}, { ...controls(), metrics })
    expect(result.after).toBe('c4')
    expect(metrics.backlog).toBeFalse()
    expect(h.calls.filter((x) => x.startsWith('page:'))).toEqual(['page:null'])
  }
  {
    const ids = Array.from({ length: 51 }, (_, i) => 'm' + String(i).padStart(2, '0'))
    const h = makeOps()
    h.ops.page = async () => ids.map((id) => ({ childID: id, candidate: cand(id) }))
    const metrics = emptyMetrics()
    const result = await sweep('maintenance', null, h.ops, () => {}, { ...controls(), metrics })
    expect(result.summary).toMatchObject({ state: 'idle', sent: 50, more: true })
    expect(result.after).toBe('m49')
    expect(metrics.backlog).toBeFalse()
  }
})

test('incomplete tail cannot request a faster check', async () => {
  const tail = cand('f')
  const cases: [Candidate, boolean][] = [
    [{ childID: 'f' } as Candidate, false],
    [{ ...tail, noticeAt: -1 }, false],
    [{ ...tail, noticeAt: 1.5 }, false],
    [{ ...tail, noticeState: 'running' }, false],
    [{ ...tail, noticeState: 'unknown' }, false],
    [{ ...tail, noticeState: 'constructor' }, false],
    [tail, true],
    [{ ...tail, noticeState: 'cancelled' }, true],
    [{ ...tail, noticeState: 'completed' }, true],
  ]
  for (const [candidate, expected] of cases) {
    const h = makeOps()
    const metrics = emptyMetrics()
    h.ops.page = async () => [
      ...['a', 'b', 'c', 'd', 'e'].map((childID) => ({ childID, candidate: cand(childID) })),
      { childID: 'f', candidate },
    ]
    const result = await sweep('auto', null, h.ops, () => {}, { metrics })
    expect(result.summary.confirmed).toBe(5)
    expect(metrics.backlog, JSON.stringify(candidate)).toBe(expected)
  }
})
test('stage clocks use the supplied clock and only their own phase', async () => {
  const h = makeOps()
  const metrics = emptyMetrics()
  let t = 0
  h.ops.page = async (after) => {
    t += 2
    return after ? [] : [{ childID: 'a', candidate: cand('a') }]
  }
  h.ops.recheck = async () => {
    t += 3
    return 'ok'
  }
  h.ops.remove = async () => {
    t += 5
  }
  await sweep('auto', null, h.ops, () => {}, { metrics, now: () => t })
  expect([metrics.pageMs, metrics.recheckMs, metrics.removeMs]).toEqual([4, 3, 5])
})
