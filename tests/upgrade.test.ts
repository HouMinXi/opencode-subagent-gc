import { expect, test } from 'bun:test'
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { fixture } from './fixture.ts'

type Plugin = typeof import('../src/server.ts').default
type Handlers = Parameters<Parameters<Plugin['setup']>[0]['rpc']['register']>[1]

// Load two real plugin copies into one realm. Count worker starts, not module imports.
async function install(root: string) {
  cpSync(import.meta.dir + '/../src', root + '/src', { recursive: true })
  appendFileSync(
    root + '/src/worker.ts',
    `\nimport { writeFileSync } from 'node:fs'\nwriteFileSync(import.meta.dir + '/started-' + crypto.randomUUID(), '1')\n`,
  )
  // Count distinct pools handling real scans, without keeping retired ones alive.
  const { Pool }: typeof import('../src/runtime.ts') = await import(root + '/src/runtime.ts')
  const enqueue = Pool.prototype.enqueue
  const seen = new WeakSet<InstanceType<typeof Pool>>()
  let count = 0
  Pool.prototype.enqueue = function (scope) {
    if (!seen.has(this)) {
      seen.add(this)
      count++
    }
    return enqueue.call(this, scope)
  }
  return () => count
}

const directory = '/lab/work'
async function start(root: string, location = directory, reload = '') {
  const plugin: Plugin = (await import(root + '/src/server.ts' + reload)).default
  let api!: Handlers
  const dispose = await plugin.setup({
    app: { version: '2.6.7' },
    location: { directory: location },
    // Mismatched ownership lets us exercise the real lock without deleting.
    session: {
      async get() {
        return { id: 'other' }
      },
    },
    rpc: {
      async register(_, handlers) {
        api = handlers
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
  })
  return { api, dispose }
}

async function preview(api: Handlers) {
  const first = await api.preview({})
  if (first.status !== 'scanning') throw Error('expected scan')
  for (let i = 0; i < 400; i++) {
    const page = await api.preview({ generation: first.generation, offset: 0 })
    if (page.status === 'ok') return page.items[0]
    if (page.status !== 'scanning') throw Error('reader unavailable')
    await Bun.sleep(5)
  }
  throw Error('scan timed out')
}

test('hot upgrades isolate preview workers but share the execution lock', async () => {
  const db = fixture()
  // fixture() requires the disposable /lab home and work directory from unit.py.
  const config = `${process.env.HOME}/.config/opencode/opencode.json`
  const temp = mkdtempSync('/tmp/release-')
  const old = temp + '/old'
  const current = temp + '/current'
  const instances: Awaited<ReturnType<typeof start>>[] = []
  let configured = false
  try {
    const oldPools = await install(old)
    const currentPools = await install(current)
    const source = old + '/src/non-report.ts'
    const original = readFileSync(source, 'utf8')
    // The older reader did not recognize output-limit continuations.
    writeFileSync(source, original.replace(' || text === LENGTH_TEXT', ''))
    const text =
      'Your last response hit the output token limit (stop reason: length). Do not apologize, recap, or repeat yourself. Break the remaining work into smaller pieces.'
    db.run("insert into session_message values('p',2,'synthetic',310,?)", [
      JSON.stringify({ time: { created: 310 }, text }),
    ])
    mkdirSync(`${process.env.HOME}/.config/opencode`, { recursive: true })
    writeFileSync(config, JSON.stringify({ plugins: [old, current] }), { flag: 'wx' })
    configured = true
    const previous = await start(old)
    instances.push(previous)
    expect(await preview(previous.api)).toMatchObject({ childID: 'c', decision: 'hold', reason: 'notice' })
    const next = await start(current)
    instances.push(next)
    expect(await preview(next.api)).toMatchObject({ childID: 'c', decision: 'candidate', reason: 'failure' })
    const sibling = await start(current, temp, '?reload')
    instances.push(sibling)
    expect(await preview(sibling.api)).toBeUndefined()
    expect(await preview(next.api)).toMatchObject({ childID: 'c', decision: 'candidate' })
    const starts = new Bun.Glob('started-*')
    for (const root of [old, current]) expect(Array.from(starts.scanSync(root + '/src'))).toHaveLength(1)
    const permit = `${process.env.HOME}/.config/opencode-subagent-gc.json`
    writeFileSync(
      permit,
      JSON.stringify({
        mode: 'maintenance',
        directory,
        acceptRisk: 'interrupt-and-recursive-delete',
      }),
      { mode: 0o600, flag: 'wx' },
    )
    try {
      const run = (api: Handlers) => api.maintenance({ confirm: 'one-batch' })
      const before = (await previous.api.stats({})).process
      const first = run(previous.api)
      expect((await next.api.stats({})).process).toEqual(before)
      const [oldResult, concurrent] = await Promise.all([first, run(next.api)])
      expect(oldResult).toMatchObject({ state: 'idle', sent: 0 })
      expect(concurrent).toEqual({ state: 'busy' })
      expect(await run(next.api)).toMatchObject({ state: 'idle', examined: 1, skipped: 1, sent: 0 })
      const snapshot = await next.api.stats({})
      expect(snapshot).toMatchObject({ batches: 1, last: { ownership: 1 } })
      expect(snapshot.process).toMatchObject({ batches: (before?.batches ?? 0) + 2 })
      expect((await previous.api.stats({})).process).toEqual(snapshot.process)
      expect((await sibling.api.stats({})).process).toBeNull()
      const peer = await start(current, directory, '?peer')
      instances.unshift(peer)
      expect(await peer.api.stats({})).toMatchObject({ batches: 0, last: null, process: snapshot.process })
      await instances.shift()!.dispose()
    } finally {
      unlinkSync(permit)
    }
    expect([oldPools(), currentPools()]).toEqual([1, 1])
    await instances.pop()!.dispose()
    await instances.pop()!.dispose()
    for (const root of [current, old]) {
      const reopened = await start(root, directory, '?reopen')
      instances.push(reopened)
      expect((await preview(reopened.api)).decision).toBe(root === old ? 'hold' : 'candidate')
    }
    expect(currentPools()).toBe(2)
    expect(oldPools()).toBe(1)
  } finally {
    try {
      await Promise.all(instances.map((instance) => instance.dispose()))
    } finally {
      if (configured) unlinkSync(config)
      db.close()
      rmSync(temp, { recursive: true })
    }
  }
})
