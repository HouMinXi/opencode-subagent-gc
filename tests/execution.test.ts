import { expect, test } from 'bun:test'
import { chmodSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { fixture } from './fixture.ts'
import { executor } from '../src/execution.ts'
import plugin from '../src/server.ts'
import { rpc } from '../src/rpc.ts'

const directory = '/lab/work'
const permit = '/lab/home/.config/opencode-subagent-gc.json'
const pending = '/lab/home/.config/opencode-subagent-gc.pending'
const confirm = { confirm: 'one-batch' }
const receipt = { mode: 'maintenance', directory, acceptRisk: 'interrupt-and-recursive-delete' }

test('maintenance is a closed request: callers cannot supply a target or forge status', () => {
  expect(Object.keys(rpc.methods).sort()).toEqual(['maintenance', 'preview', 'stats', 'status'])
  const stats = rpc.methods.stats
  expect(stats.input['~standard'].validate({})).toEqual({ value: {} })
  expect(stats.input['~standard'].validate(confirm)).toHaveProperty('issues')
  expect(stats.output['~standard'].validate({})).toHaveProperty('issues')
  const { maintenance, status } = rpc.methods
  const validate = maintenance.input['~standard'].validate
  expect(validate(confirm)).toEqual({ value: confirm })
  for (const value of [undefined, null, {}, [], { ...confirm, childID: 'p' }, { confirm: true }])
    expect(validate(value)).toHaveProperty('issues')
  expect(status.input['~standard'].validate({})).toEqual({ value: {} })
  expect(status.input['~standard'].validate(confirm)).toHaveProperty('issues')
  expect(status.output['~standard'].validate({ state: 'busy' })).toHaveProperty('issues')
  expect(maintenance.output['~standard'].validate({ state: 'busy' })).toHaveProperty('value')
})

test('guarded execution, concurrent requests, lost result and recovery across reload', async () => {
  const db = fixture()
  const folder = '/lab/home/.config/opencode'
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  chmodSync('/lab/home', 0o700)
  chmodSync('/lab/home/.config', 0o700)
  const config = folder + '/opencode.json'
  writeFileSync(config, JSON.stringify({ plugins: ['/repo'] }), { mode: 0o600 })
  let calls = 0,
    reads = 0,
    foreign = false,
    lose = true
  let handlers!: Parameters<Parameters<typeof plugin.setup>[0]['rpc']['register']>[1]
  const start = () =>
    plugin.setup({
      app: { version: '2.6.6' },
      location: { directory },
      rpc: {
        async register(_, api) {
          handlers = api
          return { async dispose() {} }
        },
      },
      event: {
        async *subscribe({ signal }) {
          await new Promise<void>((resolve) =>
            signal.addEventListener('abort', () => resolve(), { once: true }),
          )
        },
      },
      session: {
        async get({ sessionID }: { sessionID: string }) {
          reads++
          return {
            id: sessionID,
            parentID: 'p',
            projectID: 'p',
            location: { directory: foreign ? '/else' : directory },
          }
        },
        async remove({ sessionID }: { sessionID: string }) {
          calls++
          if (sessionID !== 'c' || !existsSync(pending)) throw Error('unprotected')
          if (!lose) db.run('delete from session_v2 where id=?', [sessionID])
        },
      },
    })
  let dispose = await start()
  try {
    const stats = () => handlers.stats({})
    const baseline = (await stats()).process
    expect(await stats()).toMatchObject({ batches: 0, confirmed: 0, last: null })
    expect(await handlers.maintenance(confirm)).toMatchObject({ state: 'disabled', sent: 0 })
    expect(reads).toBe(0)
    writeFileSync(permit, JSON.stringify(receipt), { mode: 0o600 })
    foreign = true
    expect(await handlers.maintenance(confirm)).toMatchObject({ skipped: 1, sent: 0 })
    expect(calls).toBe(0)
    expect(await stats()).toMatchObject({ batches: 1, last: { ownership: 1, prepared: 0 } })
    foreign = false
    const first = handlers.maintenance(confirm)
    expect(await handlers.maintenance(confirm)).toEqual({ state: 'busy' })
    expect(await first).toMatchObject({ state: 'blocked', sent: 1, unknown: 1, confirmed: 0 })
    expect(existsSync(pending)).toBe(true)
    expect(await stats()).toMatchObject({
      batches: 2,
      confirmed: 0,
      sent: 1,
      last: { prepared: 1, summary: { state: 'blocked', unknown: 1 } },
    })
    await dispose()
    dispose = await start()
    expect(await handlers.status({})).toMatchObject({ state: 'blocked', reason: 'pending' })
    expect(await handlers.maintenance(confirm)).toMatchObject({ state: 'blocked', sent: 0 })
    expect(calls).toBe(1)
    await dispose()
    rmSync(pending)
    lose = false
    dispose = await start()
    expect(await handlers.maintenance(confirm)).toMatchObject({
      state: 'idle',
      sent: 1,
      confirmed: 1,
      unknown: 0,
    })
    expect(calls).toBe(2)
    const done = await stats()
    expect(done).toMatchObject({
      batches: 1,
      sent: 1,
      confirmed: 1,
      last: { summary: { confirmed: 1 }, prepared: 1, backlog: false, historyRows: 2, noticeHolds: 0 },
    })
    const validate = rpc.methods.stats.output['~standard'].validate
    expect(validate(done)).toHaveProperty('value')
    expect(done.process).toMatchObject({
      batches: (baseline?.batches ?? 0) + 3,
      sent: (baseline?.sent ?? 0) + 2,
      confirmed: (baseline?.confirmed ?? 0) + 1,
    })
    const totals = done.process!
    expect(totals.epoch).toBeTruthy()
    expect(validate({ ...done, process: null })).toHaveProperty('value')
    for (const [field, value] of [
      ['batches', -1],
      ['batches', 1.5],
      ['sent', -1],
      ['sent', 1.5],
      ['confirmed', -1],
      ['confirmed', 0.5],
      ['epoch', 123],
    ] as const)
      expect(validate({ ...done, process: { ...totals, [field]: value } })).toHaveProperty('issues')
    const unavailable = executor('/lab/work', undefined, () => false)
    try {
      expect(unavailable.stats().process).toBeNull()
    } finally {
      unavailable.close()
    }
    for (const change of [
      { batches: 0 },
      { sent: -1 },
      { confirmed: totals.sent + 1 },
      { epoch: '' },
      { childID: 'c' },
    ])
      expect(validate({ ...done, process: { ...totals, ...change } })).toHaveProperty('issues')
    const detached = await stats()
    detached.process!.sent = 0
    expect((await stats()).process!.sent).toBe((baseline?.sent ?? 0) + 2)
    expect(done.last!.historyBytes).toBeGreaterThan(0)
    for (const change of [{ historyRows: -1 }, { historyBytes: 0.5 }, { noticeHolds: 1 }])
      expect(validate({ ...done, last: { ...done.last, ...change } })).toHaveProperty('issues')
    expect(
      validate({ ...done, last: { ...done.last, summary: { ...done.last!.summary, mode: 'preview' } } }),
    ).toHaveProperty('issues')
    expect(
      validate({ ...done, last: { ...done.last, summary: { ...done.last!.summary, state: 'running' } } }),
    ).toHaveProperty('issues')
    expect(validate({ ...done, confirmed: 2 })).toHaveProperty('issues')
    expect(validate({ ...done, last: { ...done.last, childID: 'c' } })).toHaveProperty('issues')
    expect(validate({ ...done, last: { ...done.last, ineligible: 1 } })).toHaveProperty('issues')
    if (done.last) done.last.summary.confirmed = 0
    expect((await stats()).last?.summary.confirmed).toBe(1)
    expect(existsSync(pending)).toBe(false)
    expect(db.query('select id from session_v2').values()).toEqual([['p']])
  } finally {
    await dispose()
    db.close()
    for (const path of [pending, permit, config]) rmSync(path, { force: true })
  }
}, 12000)

test('process totals retain the last 64 directories by completion, not query time', async () => {
  const db = fixture()
  mkdirSync('/lab/home/.config', { recursive: true, mode: 0o700 })
  const sessions = {
    async get(): Promise<never> {
      throw Error('empty directory')
    },
    async remove(): Promise<never> {
      throw Error('unexpected removal')
    },
  }
  const open = (i: number) => executor(`/lab/work/history-${i}`, sessions, () => true)
  const read = (i: number) => {
    const gc = open(i)
    try {
      return gc.stats().process
    } finally {
      gc.close()
    }
  }
  const finish = async (i: number) => {
    const path = `/lab/work/history-${i}`
    mkdirSync(path, { recursive: true })
    writeFileSync(permit, JSON.stringify({ ...receipt, directory: path }), { mode: 0o600 })
    const gc = open(i)
    try {
      expect(await gc.run('maintenance')).toMatchObject({ state: 'idle', sent: 0 })
      return gc.stats().process!
    } finally {
      gc.close()
    }
  }
  try {
    const first = await finish(0)
    const second = await finish(1)
    for (let i = 2; i < 64; i++) await finish(i)
    expect(read(0)).toEqual(first)
    expect(await finish(0)).toEqual({ ...first, batches: 2 })
    expect(read(1)).toEqual(second)
    await finish(64)
    expect(read(0)?.batches).toBe(2)
    expect(read(1)).toBeNull()
    const restarted = await finish(1)
    expect(restarted.epoch).not.toBe(second.epoch)
    expect(restarted.batches).toBe(1)
  } finally {
    rmSync(permit, { force: true })
    db.close()
  }
}, 15000)
