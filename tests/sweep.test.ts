import { expect, test } from 'bun:test'
import { sweep, type Candidate, type Ops, type Summary } from '../src/sweep.ts'

type Row = { childID: string; candidate?: Candidate }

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
  let active = 0
  let maxActive = 0
  const run = async <T>(name: string, fn: () => Promise<T> | T): Promise<T> => {
    calls.push(name)
    active++
    maxActive = Math.max(maxActive, active)
    try {
      return await fn()
    } finally {
      active--
    }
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
  return { ops, calls, maxActive: () => maxActive, run }
}

function fastControls(extra: { callTimeoutMs?: number; deadlineMs?: number; now?: () => number } = {}) {
  return { callTimeoutMs: 20, deadlineMs: 60_000, ...extra }
}

test('serial success reports counters, progress and resets cursor at the empty tail', async () => {
  const h = makeOps()
  const rows: Row[] = [
    { childID: 'a' },
    { childID: 'b', candidate: cand('b') },
    { childID: 'c', candidate: cand('c') },
  ]
  h.ops.page = (after) =>
    h.run('page:' + String(after), async () => {
      await Bun.sleep(1)
      return after === null ? rows : []
    })
  h.ops.remove = (c) =>
    h.run('remove:' + c.childID, async () => {
      await Bun.sleep(1)
    })
  const progress: Summary[] = []
  const result = await sweep('auto', null, h.ops, (s) => progress.push(s), fastControls())
  expect(result).toEqual({
    summary: {
      state: 'idle',
      mode: 'auto',
      reason: 'none',
      examined: 3,
      skipped: 1,
      sent: 2,
      confirmed: 2,
      unknown: 0,
      more: false,
    },
    after: null,
  })
  expect(h.calls).toEqual([
    'page:null',
    'belongs:b',
    'reserve:b',
    'verify:b',
    'recheck:b',
    'verify:b',
    'remove:b',
    'confirmed:b',
    'clear:b',
    'belongs:c',
    'reserve:c',
    'verify:c',
    'recheck:c',
    'verify:c',
    'remove:c',
    'confirmed:c',
    'clear:c',
    'page:c',
  ])
  expect(h.maxActive()).toBe(1)
  expect(progress[0]).toMatchObject({ state: 'running', mode: 'auto', reason: 'none', more: true })
  expect(progress.at(-1)).toEqual(result.summary)
  for (const s of progress) expect(s.examined).toBe(s.skipped + s.sent)
  expect(progress.every((s, i) => i === 0 || s.examined >= progress[i - 1].examined)).toBeTrue()
})

test('auto stops at five removals with more=true and resumes after the last completed id', async () => {
  const ids = ['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6']
  const h = makeOps()
  h.ops.page = (after) =>
    h.run('page:' + String(after), () => {
      const start = after === null ? 0 : ids.indexOf(after) + 1
      return start < ids.length ? ids.slice(start).map((id) => ({ childID: id, candidate: cand(id) })) : []
    })
  const first = await sweep('auto', null, h.ops, () => {}, fastControls())
  expect(first.summary).toMatchObject({
    state: 'idle',
    reason: 'none',
    examined: 5,
    skipped: 0,
    sent: 5,
    confirmed: 5,
    unknown: 0,
    more: true,
  })
  expect(first.after).toBe('c4')
  expect(h.calls.filter((x) => x.startsWith('remove:'))).toEqual([
    'remove:c0',
    'remove:c1',
    'remove:c2',
    'remove:c3',
    'remove:c4',
  ])
  const second = await sweep('auto', first.after, h.ops, () => {}, fastControls())
  expect(second.summary).toMatchObject({
    state: 'idle',
    reason: 'none',
    examined: 2,
    sent: 2,
    confirmed: 2,
    more: false,
  })
  expect(second.after).toBeNull()
})

test('exactly five removals still report more=true; an empty follow-up page clears the cursor', async () => {
  const ids = ['c0', 'c1', 'c2', 'c3', 'c4']
  const h = makeOps()
  h.ops.page = (after) =>
    h.run('page:' + String(after), () =>
      after === null ? ids.map((id) => ({ childID: id, candidate: cand(id) })) : [],
    )
  const first = await sweep('auto', null, h.ops, () => {}, fastControls())
  expect(first.after).toBe('c4')
  expect(first.summary.more).toBeTrue()
  const second = await sweep('auto', first.after, h.ops, () => {}, fastControls())
  expect(second).toEqual({
    summary: {
      state: 'idle',
      mode: 'auto',
      reason: 'none',
      examined: 0,
      skipped: 0,
      sent: 0,
      confirmed: 0,
      unknown: 0,
      more: false,
    },
    after: null,
  })
})

test('maintenance checks quiet once and stops at fifty removals', async () => {
  const ids = Array.from({ length: 55 }, (_, i) => 'm' + String(i).padStart(2, '0'))
  const h = makeOps()
  h.ops.page = (after) =>
    h.run('page:' + String(after), () =>
      after === null ? ids.map((id) => ({ childID: id, candidate: cand(id) })) : [],
    )
  const result = await sweep('maintenance', null, h.ops, () => {}, fastControls())
  expect(result.summary).toMatchObject({
    state: 'idle',
    mode: 'maintenance',
    reason: 'none',
    examined: 50,
    sent: 50,
    confirmed: 50,
    more: true,
  })
  expect(result.after).toBe('m49')
  expect(h.calls.filter((x) => x === 'quiet')).toHaveLength(1)
  expect(h.calls.filter((x) => x.startsWith('remove:'))).toHaveLength(50)
})

test('maintenance quiet refusal or failure stops before reading rows', async () => {
  for (const [quiet, state, reason] of [
    [async () => false, 'stopped', 'occupied'],
    [async () => Promise.reject(Error('quiet failed')), 'stopped', 'check'],
  ] as const) {
    const h = makeOps({ quiet })
    const result = await sweep('maintenance', null, h.ops, () => {}, fastControls())
    expect(result.summary).toMatchObject({ state, mode: 'maintenance', reason, examined: 0, more: true })
    expect(result.after).toBeNull()
    expect(h.calls.some((x) => x.startsWith('page:'))).toBeFalse()
  }
})

test('auto never calls quiet', async () => {
  const h = makeOps()
  await sweep('auto', null, h.ops, () => {}, fastControls())
  expect(h.calls.includes('quiet')).toBeFalse()
})

test('pending precheck blocks at start with zero counts and does not read', async () => {
  for (const pending of [
    () => true,
    () => {
      throw Error('unreadable')
    },
  ]) {
    const h = makeOps({ pending })
    const result = await sweep('auto', 'a', h.ops, () => {}, fastControls())
    expect(result).toEqual({
      summary: {
        state: 'blocked',
        mode: 'auto',
        reason: 'pending',
        examined: 0,
        skipped: 0,
        sent: 0,
        confirmed: 0,
        unknown: 0,
        more: false,
      },
      after: 'a',
    })
    expect(h.calls.some((x) => x.startsWith('page:'))).toBeFalse()
  }
})

test('per-call timeouts apply to reads and host calls', async () => {
  {
    const h = makeOps({ page: () => new Promise<Row[]>(() => {}) })
    const started = performance.now()
    const result = await sweep('auto', 'a', h.ops, () => {}, fastControls())
    expect(performance.now() - started).toBeLessThan(500)
    expect(result.summary).toMatchObject({ state: 'stopped', reason: 'deadline', examined: 0, more: true })
    expect(result.after).toBe('a')
  }
  {
    const h = makeOps({ belongs: () => new Promise<boolean>(() => {}) })
    h.ops.page = async () => [{ childID: 'c', candidate: cand('c') }]
    const result = await sweep('auto', 'a', h.ops, () => {}, fastControls())
    expect(result.summary).toMatchObject({ state: 'stopped', reason: 'deadline', examined: 0, more: true })
    expect(result.after).toBe('a')
  }
  {
    const h = makeOps({ remove: () => new Promise<void>(() => {}) })
    h.ops.page = async () => [{ childID: 'c', candidate: cand('c') }]
    const result = await sweep('auto', 'a', h.ops, () => {}, fastControls())
    expect(result.summary).toMatchObject({
      state: 'blocked',
      reason: 'pending',
      examined: 1,
      skipped: 0,
      sent: 1,
      confirmed: 0,
      unknown: 1,
      more: true,
    })
    expect(result.after).toBe('a')
    expect(h.calls.includes('clear:c')).toBeFalse()
    expect(h.calls.includes('confirmed:c')).toBeFalse()
  }
  {
    const h = makeOps({ confirmed: () => new Promise<boolean>(() => {}) })
    h.ops.page = async () => [{ childID: 'c', candidate: cand('c') }]
    const result = await sweep('auto', 'a', h.ops, () => {}, fastControls())
    expect(result.summary).toMatchObject({
      state: 'blocked',
      reason: 'pending',
      examined: 1,
      sent: 1,
      confirmed: 0,
      unknown: 1,
      more: true,
    })
    expect(result.after).toBe('a')
    expect(h.calls.includes('clear:c')).toBeFalse()
  }
})

test('sixty second dispatch deadline stops new calls and clears an unsent credential', async () => {
  let now = 0
  const h = makeOps()
  h.ops.page = async () => [{ childID: 'c', candidate: cand('c') }]
  h.ops.recheck = () =>
    h.run('recheck:c', () => {
      now = 200
      return 'ok' as const
    })
  const result = await sweep('auto', 'a', h.ops, () => {}, fastControls({ deadlineMs: 100, now: () => now }))
  expect(result.summary).toMatchObject({
    state: 'stopped',
    reason: 'deadline',
    examined: 0,
    sent: 0,
    more: true,
  })
  expect(result.after).toBe('a')
  expect(h.calls).toContain('reserve:c')
  expect(h.calls).toContain('verify:c')
  expect(h.calls).toContain('clear:c')
  expect(h.calls.includes('remove:c')).toBeFalse()
})

test('cancellation stops before dispatch, clears unsent work and still verifies in-flight removal', async () => {
  {
    const h = makeOps({ allowed: () => false })
    const result = await sweep('auto', null, h.ops, () => {}, fastControls())
    expect(result.summary).toMatchObject({ state: 'stopped', reason: 'cancelled', examined: 0, more: true })
    expect(h.calls.some((x) => x.startsWith('page:'))).toBeFalse()
  }
  {
    let allowed = true
    const h = makeOps({ allowed: () => allowed })
    h.ops.page = async () => [{ childID: 'c', candidate: cand('c') }]
    h.ops.recheck = (c) =>
      h.run('recheck:' + c.childID, () => {
        allowed = false
        return 'ok' as const
      })
    const result = await sweep('auto', null, h.ops, () => {}, fastControls())
    expect(result.summary).toMatchObject({
      state: 'stopped',
      reason: 'cancelled',
      examined: 0,
      sent: 0,
      more: true,
    })
    expect(result.after).toBeNull()
    expect(h.calls).toContain('clear:c')
    expect(h.calls.includes('remove:c')).toBeFalse()
  }
  {
    let allowed = true
    const h = makeOps({ allowed: () => allowed })
    h.ops.page = async () => [{ childID: 'c', candidate: cand('c') }]
    h.ops.remove = (c) =>
      h.run('remove:' + c.childID, () => {
        allowed = false
      })
    const result = await sweep('auto', null, h.ops, () => {}, fastControls())
    expect(result.summary).toMatchObject({
      state: 'stopped',
      reason: 'cancelled',
      examined: 1,
      sent: 1,
      confirmed: 1,
      unknown: 0,
      more: true,
    })
    expect(result.after).toBe('c')
    expect(h.calls).toContain('confirmed:c')
    expect(h.calls).toContain('clear:c')
  }
})

test('credential failures block with pending and never clear unknown removal', async () => {
  {
    const h = makeOps()
    h.ops.page = async () => [{ childID: 'c', candidate: cand('c') }]
    h.ops.reserve = () => {
      throw Error('write failed')
    }
    const result = await sweep('auto', 'a', h.ops, () => {}, fastControls())
    expect(result.summary).toMatchObject({
      state: 'blocked',
      reason: 'pending',
      examined: 0,
      sent: 0,
      more: true,
    })
    expect(result.after).toBe('a')
    expect(h.calls.includes('remove:c')).toBeFalse()
  }
  {
    const h = makeOps()
    h.ops.page = async () => [{ childID: 'c', candidate: cand('c') }]
    h.ops.reserve = () => ({
      verify: () => {
        throw Error('changed')
      },
      clear: () => {
        throw Error('must not clear')
      },
    })
    const result = await sweep('auto', 'a', h.ops, () => {}, fastControls())
    expect(result.summary).toMatchObject({
      state: 'blocked',
      reason: 'pending',
      examined: 0,
      sent: 0,
      more: true,
    })
    expect(result.after).toBe('a')
    expect(h.calls.includes('remove:c')).toBeFalse()
  }
  {
    const h = makeOps()
    h.ops.page = async () => [{ childID: 'c', candidate: cand('c') }]
    h.ops.recheck = async () => 'skip'
    h.ops.reserve = () => ({
      verify: () => {},
      clear: () => {
        throw Error('clear failed')
      },
    })
    const result = await sweep('auto', 'a', h.ops, () => {}, fastControls())
    expect(result.summary).toMatchObject({
      state: 'blocked',
      reason: 'pending',
      examined: 0,
      sent: 0,
      more: true,
    })
    expect(result.after).toBe('a')
  }
  {
    const h = makeOps()
    h.ops.page = async () => [{ childID: 'c', candidate: cand('c') }]
    h.ops.reserve = () => ({
      verify: () => {},
      clear: () => {
        throw Error('clear failed')
      },
    })
    const result = await sweep('auto', 'a', h.ops, () => {}, fastControls())
    expect(result.summary).toMatchObject({
      state: 'blocked',
      reason: 'pending',
      examined: 1,
      sent: 1,
      confirmed: 1,
      unknown: 0,
      more: true,
    })
    expect(result.after).toBe('c')
  }
})

test('belongs and recheck vetoes skip, while global occupancy stops the batch', async () => {
  {
    const h = makeOps({ belongs: async () => false })
    h.ops.page = async (after) => (after === null ? [{ childID: 'c', candidate: cand('c') }] : [])
    const result = await sweep('auto', null, h.ops, () => {}, fastControls())
    expect(result.summary).toMatchObject({
      state: 'idle',
      reason: 'none',
      examined: 1,
      skipped: 1,
      sent: 0,
      more: false,
    })
    expect(result.after).toBeNull()
    expect(h.calls.includes('reserve:c')).toBeFalse()
  }
  {
    const h = makeOps({ recheck: async () => 'skip' })
    h.ops.page = async (after) => (after === null ? [{ childID: 'c', candidate: cand('c') }] : [])
    const result = await sweep('auto', null, h.ops, () => {}, fastControls())
    expect(result.summary).toMatchObject({
      state: 'idle',
      reason: 'none',
      examined: 1,
      skipped: 1,
      sent: 0,
      more: false,
    })
    expect(h.calls).toContain('clear:c')
    expect(h.calls.includes('remove:c')).toBeFalse()
  }
  {
    const h = makeOps({ recheck: async () => 'occupied' })
    h.ops.page = async () => [{ childID: 'c', candidate: cand('c') }]
    const result = await sweep('auto', 'a', h.ops, () => {}, fastControls())
    expect(result.summary).toMatchObject({
      state: 'stopped',
      reason: 'occupied',
      examined: 0,
      skipped: 0,
      sent: 0,
      more: true,
    })
    expect(result.after).toBe('a')
    expect(h.calls).toContain('clear:c')
    expect(h.calls.includes('remove:c')).toBeFalse()
  }
  {
    const h = makeOps({ recheck: () => Promise.reject(Error('unknown state')) })
    h.ops.page = async () => [{ childID: 'c', candidate: cand('c') }]
    const result = await sweep('auto', 'a', h.ops, () => {}, fastControls())
    expect(result.summary).toMatchObject({
      state: 'stopped',
      reason: 'check',
      examined: 0,
      sent: 0,
      more: true,
    })
    expect(result.after).toBe('a')
    expect(h.calls).toContain('clear:c')
  }
})

test('remove and postcheck failures leave the credential and cursor untouched', async () => {
  for (const [name, setup, state, reason] of [
    [
      'remove error',
      (h: ReturnType<typeof makeOps>) => {
        h.ops.remove = () => Promise.reject(Error('host failed'))
      },
      'blocked',
      'pending',
    ],
    [
      'confirmed false',
      (h: ReturnType<typeof makeOps>) => {
        h.ops.confirmed = async () => false
      },
      'blocked',
      'pending',
    ],
    [
      'confirmed error',
      (h: ReturnType<typeof makeOps>) => {
        h.ops.confirmed = () => Promise.reject(Error('read failed'))
      },
      'blocked',
      'pending',
    ],
  ] as const) {
    const h = makeOps()
    h.ops.page = async () => [{ childID: 'c', candidate: cand('c') }]
    setup(h)
    const result = await sweep('auto', 'a', h.ops, () => {}, fastControls())
    expect(result.summary, name).toMatchObject({
      state,
      reason,
      examined: 1,
      skipped: 0,
      sent: 1,
      confirmed: 0,
      unknown: 1,
      more: true,
    })
    expect(result.after, name).toBe('a')
    expect(h.calls.includes('clear:c'), name).toBeFalse()
  }
})

test('initial scan stops at one thousand rows with more=true even on an exact boundary', async () => {
  const ids = Array.from({ length: 1001 }, (_, i) => 'r' + String(i).padStart(4, '0'))
  const h = makeOps()
  h.ops.page = (after) =>
    h.run('page:' + String(after), () => {
      const start = after === null ? 0 : ids.indexOf(after) + 1
      return ids.slice(start, start + 100).map((id) => ({ childID: id }))
    })
  const result = await sweep('auto', null, h.ops, () => {}, fastControls())
  expect(result.summary).toMatchObject({
    state: 'idle',
    reason: 'none',
    examined: 1000,
    skipped: 1000,
    sent: 0,
    confirmed: 0,
    unknown: 0,
    more: true,
  })
  expect(result.after).toBe('r0999')
  expect(h.calls.filter((x) => x.startsWith('page:'))).toHaveLength(10)
})

test('malformed page ordering stops as a check failure without advancing', async () => {
  const h = makeOps()
  h.ops.page = async () => [{ childID: 'b' }, { childID: 'a' }]
  const result = await sweep('auto', null, h.ops, () => {}, fastControls())
  expect(result.summary).toMatchObject({
    state: 'stopped',
    reason: 'check',
    examined: 1,
    skipped: 1,
    more: true,
  })
  expect(result.after).toBe('b')
})
