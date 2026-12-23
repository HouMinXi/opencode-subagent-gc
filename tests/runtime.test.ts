import { test, expect } from 'bun:test'
import { fixture, delivery } from './fixture.ts'
import { rpc, type Query, type Result } from '../src/rpc.ts'
import { Scope, Pool, events } from '../src/runtime.ts'
import plugin from '../src/server.ts'
import { chmodSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import type { Worker } from 'node:worker_threads'

async function until(ok: () => boolean) {
  const end = performance.now() + 2500
  while (!ok()) {
    if (performance.now() > end) throw Error('condition not met')
    await Bun.sleep(5)
  }
}
async function page(scope: Scope) {
  const first = scope.query({})
  expect(first.status).toBe('scanning')
  if (first.status !== 'scanning') throw Error('no generation')
  expect(scope.query({})).toEqual(first)
  const query = { generation: first.generation, offset: 0 }
  await until(() => scope.query(query).status !== 'scanning')
  return query
}
test('strict input and output', () => {
  const { input, output } = rpc.methods.preview
  for (const v of [
    null,
    [],
    { directory: '/' },
    { offset: 0 },
    { generation: 'x' },
    { generation: '', offset: 0 },
    ...[-1, 1.1, 1e30].map((offset) => ({ generation: 'x', offset })),
    { generation: 'x', offset: 0, delete: true },
  ])
    expect(input['~standard'].validate(v).issues).toBeDefined()
  expect(
    output['~standard'].validate({ status: 'scanning', generation: 'x', items: [] }).issues,
  ).toBeDefined()
})

test('live estimates vs published generations, isolation and identity loss', async () => {
  const db = fixture()
  const pool = new Pool()
  const a = new Scope('/lab/work', pool),
    b = new Scope('/other', pool)
  function emit(type: string, sessionID: string) {
    if (events.includes('session.' + type)) a.event({ type: 'session.' + type, data: { sessionID } })
  }
  const is = (reason: string) => a.estimate.get('c')?.reason === reason
  try {
    db.transaction(() => {
      for (let i = 0; i < 105; i++) db.run("insert into session_v2(id,parent_id) values(?,'p')", ['d' + i])
    })()
    const [qa, qb] = await Promise.all([page(a), page(b)])
    expect(b.query(qb)).toMatchObject({ status: 'ok', total: 0, nextOffset: null })
    expect(a.query(qb)).toEqual({ status: 'unavailable', reason: 'stale' })
    expect(a.query(qa)).toMatchObject({ status: 'ok', total: 106, nextOffset: 100 })
    expect(a.query({ ...qa, offset: 100 })).toMatchObject({ status: 'ok', nextOffset: null })
    for (const offset of [1, 200])
      expect(a.query({ ...qa, offset })).toEqual({ status: 'unavailable', reason: 'offset' })
    const original = a.query(qa)
    expect(rpc.methods.preview.output['~standard'].validate(original).issues).toBeUndefined()
    db.run("insert into session_inbox values('p','synthetic',?)", [delivery('c')])
    emit('inbox.enqueued', 'p')
    await until(() => is('busy'))
    db.exec('delete from session_inbox')
    emit('inbox.delivered', 'p')
    emit('inbox.enqueued', 'p')
    await until(() => is('failure'))
    db.exec(`update session_v2 set idle_outcome='succeeded' where id='c';
      update session_message set data='{"outcome":"succeeded"}' where session_id='c'`)
    db.run("update session_message set data=? where session_id='p'", [delivery('c', 'completed')])
    emit('execution.succeeded', 'c')
    await until(() => is('success'))
    for (const change of ['model.selected', 'agent.selected']) {
      db.exec("insert into session_message values('c',2,'control',400,'{}')")
      emit(change, 'c')
      await until(() => is('terminal'))
      db.exec('delete from session_message where seq=2')
      emit('execution.succeeded', 'c')
      await until(() => is('success'))
    }
    db.run("update session_v2 set time_updated=? where id='c'", [Date.now() - 3_599_850])
    emit('permissions', 'c')
    await until(() => a.estimate.get('c')?.decision === 'wait')
    await until(() => a.estimate.get('c')?.decision === 'candidate')
    for (const [type, col, reason] of [
      ['archived', 'time_archived', 'relation'],
      ['compaction.started', 'time_compacting', 'busy'],
      ['metadata.updated', 'metadata', 'relation'],
      ['revert.staged', 'revert', 'relation'],
    ]) {
      db.exec(`update session_v2 set ${col}=1 where id='c'`)
      emit(type, 'c')
      await until(() => is(reason))
      db.exec(`update session_v2 set ${col}=null where id='c'`)
      emit('execution.started', 'c')
      await until(() => is('success'))
    }
    db.exec("update session_v2 set directory='/other' where id='c'")
    emit('moved', 'c')
    await until(() => !a.estimate.has('c'))
    db.exec("update session_v2 set directory='/lab/work' where id='c'")
    emit('moved', 'c')
    await until(() => is('success'))
    db.exec("delete from session_v2 where id='p'")
    emit('deleted', 'p')
    await until(() => is('relation'))
    expect(a.query(qa)).toEqual(original)
    const next = await page(a)
    expect(a.query(qa)).toEqual({ status: 'unavailable', reason: 'stale' })
    expect(b.query(qb).status).toBe('ok')
    const pending = a.query({})
    db.exec("insert into session_v2(id,parent_id) values('a','c')")
    emit('created', 'a')
    if (pending.status !== 'scanning') throw Error('no generation')
    const poll = { generation: pending.generation, offset: 0 }
    await until(() => a.query(poll).status !== 'scanning')
    expect(a.query(poll)).toMatchObject({ status: 'ok', total: 107 })
    chmodSync(db.filename + '-wal', 0o640)
    expect(a.query(next)).toEqual({ status: 'unavailable', reason: 'offline' })
    expect(b.query(qb).status).toBe('unavailable')
  } finally {
    await a.dispose()
    await b.dispose()
    db.close()
  }
})

test('only tested host versions activate a globally enabled reader', async () => {
  const config = '/lab/home/.config/opencode/opencode.json'
  mkdirSync('/lab/home/.config/opencode', { recursive: true })
  writeFileSync(config, JSON.stringify({ plugins: ['/repo'] }))
  try {
    for (const version of ['2.6.5', '2.6.8', '2.6.7-dev', '2.6.70', '2.6.6', '2.6.7']) {
      let subscriptions = 0
      const dispose = await plugin.setup({
        app: { version },
        location: { directory: '/lab/work' },
        rpc: {
          async register() {
            return { async dispose() {} }
          },
        },
        event: {
          subscribe() {
            subscriptions++
            return (async function* () {})()
          },
        },
      })
      try {
        expect(subscriptions).toBe(version === '2.6.6' || version === '2.6.7' ? 1 : 0)
      } finally {
        await dispose()
      }
    }
  } finally {
    unlinkSync(config)
  }
})

test('global enablement, stream loss, reader cancellation, reconnect and disposal', async () => {
  const db = fixture()
  let preview!: (q: Query, ctx?: { signal: AbortSignal }) => Promise<Result>
  let subscriptions = 0,
    unregistered = 0
  let disconnect!: () => void
  let signal!: AbortSignal
  const context: Parameters<typeof plugin.setup>[0] = {
    app: { version: '2.6.6' },
    options: {},
    location: { directory: '/lab/work' },
    rpc: {
      async register(_, handlers) {
        preview = handlers.preview
        return {
          async dispose() {
            unregistered++
          },
        }
      },
    },
    event: {
      subscribe(options) {
        subscriptions++
        signal = options.signal
        return (async function* () {
          if (subscriptions === 2) yield { type: 'session.permissions', data: { sessionID: 'c' } }
          await new Promise<void>((resolve) => {
            disconnect = resolve
            signal.addEventListener('abort', () => resolve(), { once: true })
          })
        })()
      },
    },
  }
  const disabled = await plugin.setup(context)
  expect((await preview({})).status).toBe('unavailable')
  expect(subscriptions).toBe(0)
  await disabled()
  mkdirSync('/lab/home/.config/opencode', { recursive: true })
  writeFileSync('/lab/home/.config/opencode/opencode.json', JSON.stringify({ plugins: ['/repo'] }))
  const dispose = await plugin.setup(context)
  try {
    const start = await preview({})
    if (start.status !== 'scanning') throw Error('expected scanning')
    const q = { generation: start.generation, offset: 0 }
    await expect(preview(q, { signal: AbortSignal.abort() })).rejects.toThrow()
    async function finish(q: Query) {
      for (let n = 0; n < 100; n++) {
        const r = await preview(q)
        if (r.status !== 'scanning') return r
        await Bun.sleep(10)
      }
      throw Error('timeout')
    }
    expect(await finish(q)).toMatchObject({ status: 'ok', total: 1 })
    disconnect()
    await Bun.sleep(10)
    expect((await preview(q)).status).toBe('unavailable')
    await until(() => subscriptions === 2)
    expect((await preview(q)).status).toBe('unavailable')
    disconnect()
    await until(() => subscriptions === 3)
    disconnect()
    await Bun.sleep(10)
    const next = await preview({})
    expect(subscriptions).toBe(4)
    if (next.status !== 'scanning') throw Error('reconnect failed')
    expect(await finish({ generation: next.generation, offset: 0 })).toMatchObject({ status: 'ok', total: 1 })
    await preview({})
  } finally {
    await dispose()
    db.close()
  }
  expect(signal.aborted).toBeTrue()
  expect(unregistered).toBe(2)
  expect((await preview({})).status).toBe('unavailable')
})

test('expired reads quarantine the shared worker, queued expiry stays local', async () => {
  let forced = 0,
    starts = 0
  class Stuck extends EventEmitter {
    postMessage() {}
    async terminate() {
      forced++
      return 0
    }
  }
  const worker = new Stuck()
  let retired = 0
  const pool = new Pool(
    () => {
      starts++
      return worker as unknown as Worker
    },
    () => retired++,
  )
  const a = new Scope('a', pool),
    b = new Scope('b', pool)
  const running = a.query({})
  b.query({})
  b.scan!.deadline = performance.now()
  expect(b.query({}).status).toBe('unavailable')
  expect(a.query({})).toEqual(running)
  b.query({})
  for (let i = 0; i < 1000; i++) b.event({ type: 'session.permissions', data: { sessionID: `${i}` } })
  expect(b.scan).toBeDefined()
  b.event({ type: 'session.permissions', data: { sessionID: '1000' } })
  expect(b.scan).toBeUndefined()
  a.scan!.deadline = performance.now()
  expect(a.query({}).status).toBe('unavailable')
  const time = performance.now()
  await a.dispose()
  await b.dispose()
  expect(performance.now() - time).toBeLessThan(2500)
  expect(forced).toBe(1)
  expect(retired).toBe(0)
  const fresh = new Scope('a', pool)
  expect(fresh.query({}).status).toBe('unavailable')
  expect(starts).toBe(1)
  worker.emit('exit', 0)
  expect(retired).toBe(0)
  await fresh.dispose()
  expect(retired).toBe(1)
})
