import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fixture, delivery } from '../fixture.ts'
import type { Query, Result } from '../../src/rpc.ts'

assert.equal(process.env.HOME, '/lab/home')
assert.equal(process.cwd(), '/repo')
const mode = process.argv[2]
if (!mode) {
  for (const id of ['normal', 'remove', 'write', 'persistent', 'normal', '100', '500', '1000']) {
    const run = spawnSync(process.execPath, [import.meta.path, id], {
      encoding: 'utf8',
      timeout: 15000,
      env: { HOME: '/lab/home', PATH: '/bin:/usr/bin' },
    })
    const failure = ['remove', 'write', 'persistent'].includes(id)
    console.log(id, run.status, run.stdout, run.stderr)
    assert.equal(run.status, failure ? 1 : 0)
    assert.ok(run.stdout.includes(failure ? `violation: ${id}` : `pass: ${id}`))
  }
  process.exit(0)
}

// Only the temporary copy's SQLite binding is instrumented. The host connection
// stays outside the observer so the content-diff control is independent.
const dir = mkdtempSync('/tmp/observer-')
cpSync('/repo/src', dir + '/src', { recursive: true })
const reader = dir + '/src/reader.ts'
const original = readFileSync(reader, 'utf8')
assert.equal(original.split('bun:sqlite').length, 2)
writeFileSync(reader, original.replace('bun:sqlite', './probe.ts'))
cpSync('/repo/tests/readonly/probe.ts', dir + '/src/probe.ts')
if (mode === 'write') {
  const copy = readFileSync(reader, 'utf8')
  const anchor = "db.run('PRAGMA query_only=ON')"
  assert.ok(copy.includes(anchor))
  writeFileSync(
    reader,
    copy.replace(anchor, `${anchor};try { db.exec("update session_v2 set doorbell=1") } catch {}`),
  )
}
mkdirSync('/lab/home/.config/opencode', { recursive: true })
writeFileSync('/lab/home/.config/opencode/opencode.json', JSON.stringify({ plugins: [dir] }))
const host = fixture()
const n = Number(mode) || 1
const expected = new Map<string, string>()
const cases = [
  ['failed', 'error', 'candidate/failure'],
  ['interrupted', 'cancelled', 'candidate/cancelled'],
  ['succeeded', 'completed', 'candidate/success'],
  ['succeeded', 'cancelled', 'hold/invalid'],
  ['succeeded', 'completed', 'wait/success'],
]
host.transaction(() => {
  host.exec(
    "delete from session_message; delete from session_v2 where id='c';create index children on session_v2(parent_id)",
  )
  for (let i = 0; i < n; i++) {
    const id = 'child' + i.toString().padStart(4, '0')
    const [outcome, state, pair] = cases[i % cases.length]
    const updated = pair === 'wait/success' ? Date.now() : 201
    host.run("insert into session_v2(id,parent_id,idle_outcome,time_updated) values(?,'p',?,?)", [
      id,
      outcome,
      updated,
    ])
    host.run("insert into session_message values(?,1,'idle',200,?)", [id, JSON.stringify({ outcome })])
    host.run("insert into session_message values('p',?,'synthetic',300,?)", [i + 1, delivery(id, state)])
    expected.set(id, pair)
  }
})()
function snapshot() {
  const files = readdirSync('/lab/home/.local/share/opencode').sort()
  const tables = ['session_v2', 'session_message', 'session_inbox', 'job', 'automation'].map((t) =>
    host.query(`select * from ${t} order by rowid`).all(),
  )
  return JSON.stringify([files, tables])
}
let preview!: (q: Query) => Promise<Result>
const before = snapshot()
const calls: string[] = []
const session = new Proxy({} as Record<string, () => void>, {
  get: (_, name) => () => calls.push(String(name)),
})
const plugin: typeof import('../../src/server.ts').default = (await import(dir + '/src/server.ts')).default
let unsubscribed = false,
  disposed = false
const ctx = {
  app: { version: '2.6.6' },
  location: { directory: '/lab/work' },
  session,
  rpc: {
    async register(_: unknown, handlers: { preview: typeof preview }) {
      preview = handlers.preview
      return {
        async dispose() {
          disposed = true
        },
      }
    },
  },
  event: {
    async *subscribe({ signal }: { signal: AbortSignal }) {
      await new Promise<void>((resolve) =>
        signal.addEventListener(
          'abort',
          () => {
            unsubscribed = true
            resolve()
          },
          { once: true },
        ),
      )
    },
  },
}
const cleanup = await plugin.setup(ctx)
async function firstPage() {
  const first = await preview({})
  assert.ok(first.status === 'scanning')
  for (let i = 0; i < 2200; i++) {
    const res = await preview({ generation: first.generation, offset: 0 })
    if (res.status === 'ok') return res
    assert.equal(res.status, 'scanning')
    await Bun.sleep(5)
  }
  throw Error('scan timed out')
}
// Separate the startup read from the measured user scan.
await firstPage()
const log = dir + '/src/probe.log'
const trace = () => readFileSync(log, 'utf8').trim().split('\n')
const offset = trace().length
const start = performance.now()
let page = await firstPage()
const generation = page.generation
const pairs = [...expected.values()]
for (const [group, counts] of Object.entries(page.counts)) {
  assert.equal(
    Object.values(counts).reduce((a, b) => a + b, 0),
    n,
  )
  for (const [label, count] of Object.entries(counts))
    assert.equal(count, pairs.filter((p) => p.split('/')[group === 'byDecision' ? 0 : 1] === label).length)
}
let last = ''
for (;;) {
  assert.equal(page.total, n)
  assert.equal(page.generation, generation)
  for (const item of page.items) {
    assert.ok(item.childID > last)
    last = item.childID
    assert.equal(expected.get(last), item.decision + '/' + item.reason)
    assert.ok(expected.delete(last))
  }
  if (page.nextOffset === null) break
  const next = await preview({ generation, offset: page.nextOffset })
  assert.ok(next.status === 'ok')
  page = next
}
assert.equal(expected.size, 0)
const elapsed = performance.now() - start
if (mode === 'remove') session.remove()
if (mode === 'persistent') host.run('update session_v2 set doorbell=1')
await cleanup()
assert.ok(disposed && unsubscribed)
const records = trace()
assert.equal(records.filter((r) => r === 'open').length, 1)
assert.ok(records.includes('close'))
const measured = records.slice(offset)
const batches = measured.filter((r) => r === 'batch').length
const noticeReads = measured.filter((r) => r === 'notices').length
assert.equal(batches, Math.floor(n / 100) + 1) // exact multiple: final empty read
// The first page needs the oldest receipt. The other pages reuse its scan.
assert.equal(noticeReads, 1)
const violations = [...calls, ...records.filter((r) => r === 'write')]
if (before !== snapshot()) violations.push('persistent')
host.close()
if (violations.length) {
  assert.deepEqual(violations, [mode])
  console.log('violation:', mode)
  process.exit(1)
}
console.log(
  `pass: ${mode} n=${n} batches=${batches} noticeReads=${noticeReads} elapsedMs=${elapsed.toFixed(1)} peakKiB=${process.resourceUsage().maxRSS} writes=0 sessionCalls=0`,
)
