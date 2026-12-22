import { expect, test } from 'bun:test'
import { chmodSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { fixture } from './fixture.ts'
import plugin from '../src/server.ts'
import { rpc } from '../src/rpc.ts'

const directory = '/lab/work'
const permit = '/lab/home/.config/opencode-subagent-gc.json'
const pending = '/lab/home/.config/opencode-subagent-gc.pending'
const confirm = { confirm: 'one-batch' }
const receipt = { mode: 'maintenance', directory, acceptRisk: 'interrupt-and-recursive-delete' }

test('maintenance is a closed request: callers cannot supply a target or forge status', () => {
  expect(Object.keys(rpc.methods).sort()).toEqual(['maintenance', 'preview', 'status'])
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
    expect(await handlers.maintenance(confirm)).toMatchObject({ state: 'disabled', sent: 0 })
    expect(reads).toBe(0)
    writeFileSync(permit, JSON.stringify(receipt), { mode: 0o600 })
    foreign = true
    expect(await handlers.maintenance(confirm)).toMatchObject({ skipped: 1, sent: 0 })
    expect(calls).toBe(0)
    foreign = false
    const first = handlers.maintenance(confirm)
    expect(await handlers.maintenance(confirm)).toEqual({ state: 'busy' })
    expect(await first).toMatchObject({ state: 'blocked', sent: 1, unknown: 1, confirmed: 0 })
    expect(existsSync(pending)).toBe(true)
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
    expect(existsSync(pending)).toBe(false)
    expect(db.query('select id from session_v2').values()).toEqual([['p']])
  } finally {
    await dispose()
    db.close()
    for (const path of [pending, permit, config]) rmSync(path, { force: true })
  }
}, 12000)
