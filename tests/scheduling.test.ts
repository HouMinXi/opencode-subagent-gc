import { expect, test } from 'bun:test'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { executor } from '../src/execution.ts'
import { delivery, fixture } from './fixture.ts'

const directory = '/lab/work'
const config = '/lab/home/.config'
const pending = `${config}/opencode-subagent-gc.pending`

test('default clock rounds the first timeout up without duplicating it', () => {
  const original = globalThis.setTimeout
  const delays: number[] = []
  const gc = executor(
    directory,
    {
      async get() {
        throw Error('unexpected lookup')
      },
      async remove() {
        throw Error('unexpected removal')
      },
    },
    () => false,
  )
  try {
    globalThis.setTimeout = ((fire: () => void, ms: number) => {
      delays.push(ms)
      return original(fire, ms)
    }) as typeof setTimeout
    gc.schedule()
    gc.schedule()
    expect(delays).toEqual([300001])
  } finally {
    globalThis.setTimeout = original
    gc.close()
  }
})

test('automatic sweeps use fresh approval, back off on pressure, and share their cooldown', async () => {
  const db = fixture()
  mkdirSync(config, { recursive: true, mode: 0o700 })
  chmodSync(config, 0o700)
  const approve = (adaptive: boolean) =>
    writeFileSync(
      `${config}/opencode-subagent-gc.json`,
      JSON.stringify({
        mode: 'auto',
        directory,
        acceptRisk: 'interrupt-and-recursive-delete',
        ...(adaptive ? { pace: 'adaptive' } : {}),
      }),
      { mode: 0o600 },
    )
  let now = 0.07
  let workMs = 0
  let lost = false
  let replaceOnLastSend = false
  let queued: { ms: number; fire: () => Promise<void> } | undefined
  const removed: string[] = []
  const sessions = {
    async get({ sessionID }: { sessionID: string }) {
      return { id: sessionID, parentID: 'p', projectID: 'p', location: { directory } }
    },
    async remove({ sessionID }: { sessionID: string }) {
      expect(existsSync(pending)).toBeTrue()
      removed.push(sessionID)
      now += workMs
      if (lost) throw Error('no acknowledgement')
      db.run('delete from session_v2 where id=?', [sessionID])
      if (replaceOnLastSend && removed.length % 5 === 0) {
        rmSync(`${config}/opencode-subagent-gc.json`)
        approve(true)
      }
    },
  }
  const clock = {
    get current() {
      return now
    },
    now() {
      return this.current
    },
    arm(ms: number, fire: () => Promise<void>) {
      if (queued) throw Error('duplicate timer')
      queued = { ms, fire }
      return () => {
        queued = undefined
      }
    },
  }
  const create = () => executor(directory, sessions, () => true, clock)
  const tick = async (expected: number, late = 0) => {
    expect(queued?.ms).toBe(expected)
    const current = queued!
    queued = undefined
    now += expected + late
    await current.fire()
  }
  let gc = create()
  const peerRoot = mkdtempSync('/tmp/cooldown-')
  try {
    db.transaction(() => {
      for (let i = 2; i <= 226; i++) {
        const id = 's' + String(i).padStart(3, '0')
        db.run("insert into session_v2(id,parent_id) values(?,'p')", [id])
        db.run(`insert into session_message values(?,1,'idle',200,'{"outcome":"failed"}')`, [id])
        db.run("insert into session_message values('p',?,'synthetic',300,?)", [i, delivery(id)])
      }
    })()
    approve(false)
    gc.schedule()
    gc.schedule()
    await tick(300000)
    expect(removed).toHaveLength(5)
    approve(true)
    await tick(300000)
    expect(removed).toHaveLength(10)
    expect(gc.stats().last?.backlog).toBeTrue()
    approve(false)
    await tick(120000)
    expect(removed).toHaveLength(10)
    await tick(300000)
    expect(removed).toHaveLength(15)
    approve(true)
    await tick(300000)
    expect(removed).toHaveLength(20)
    await tick(120000, 55)
    expect(removed).toHaveLength(20)
    await tick(600000)
    expect(removed).toHaveLength(25)
    await tick(120000)
    expect(removed).toHaveLength(30)
    // Even identical content in a replacement permit invalidates the shortcut.
    rmSync(`${config}/opencode-subagent-gc.json`)
    approve(true)
    await tick(120000)
    expect(removed).toHaveLength(30)
    await tick(300000)
    gc.cancel()
    await tick(120000)
    expect(removed).toHaveLength(35)
    workMs = 200
    await tick(300000)
    expect(gc.stats().last).toMatchObject({ elapsedMs: 1000, removeMs: 1000 })
    workMs = 0
    await tick(600000)
    expect(removed).toHaveLength(45)
    const stale = queued!.fire
    gc.close()
    await stale()
    expect(queued).toBeUndefined()
    gc = create()
    gc.schedule()
    const starts: number[] = []
    for (let i = 0; i < 32; i++) {
      await tick(i === 0 ? 300000 : 120000)
      starts.push(now)
      expect(gc.stats().sent).toBe((i + 1) * 5)
      if (i === 29) {
        expect(gc.stats().confirmed).toBe(150)
        expect(now - starts[0]).toBeLessThan(3600000)
      }
    }
    expect(starts[30] - starts[0]).toBeGreaterThanOrEqual(3600000)
    expect(removed).toHaveLength(205)
    // Hold the fast callback aside while a second executor becomes due. A
    // stale callback should be discarded before classifying its timer lag.
    const fast = queued!
    queued = undefined
    const other = create()
    other.schedule()
    await tick(300000)
    expect(other.stats().confirmed).toBe(5)
    other.close()
    await fast.fire()
    expect(removed).toHaveLength(210)
    expect(queued!.ms).toBe(300000)
    const primary = queued!
    queued = undefined
    // Another installation must honor the first one's last automatic sweep.
    cpSync(import.meta.dir + '/../src', peerRoot + '/src', { recursive: true })
    const otherInstall: typeof import('../src/execution.ts') = await import(peerRoot + '/src/execution.ts')
    const peer = otherInstall.executor(directory, sessions, () => true, clock)
    peer.schedule()
    const contender = queued!
    queued = undefined
    now += 300000
    await primary.fire()
    const next = queued!
    queued = undefined
    now += 1
    await contender.fire()
    expect(peer.stats().batches).toBe(0)
    expect(removed).toHaveLength(215)
    peer.close()
    queued = next
    db.run("update session_v2 set doorbell=1 where id='p'")
    await tick(120000)
    expect(gc.stats().last).toMatchObject({ ancestorBusy: 11, prepared: 0, backlog: false })
    db.run("update session_v2 set doorbell=0 where id='p'")
    // A second timer fires while the first executor still owns the batch.
    // Replace the permit during the fifth removal, before the batch returns.
    const due = queued!
    queued = undefined
    const concurrent = create()
    concurrent.schedule()
    const overlapping = queued!
    queued = undefined
    expect(due.ms).toBe(300000)
    expect(overlapping.ms).toBe(due.ms)
    now += due.ms
    replaceOnLastSend = true
    const prior = concurrent.stats().process!
    expect(gc.stats().process).toEqual(prior)
    const active = due.fire()
    expect(gc.status().state).toBe('running')
    expect(concurrent.stats().process).toEqual(prior)
    await overlapping.fire()
    expect(concurrent.stats().batches).toBe(0)
    expect(queued!.ms).toBe(300000)
    concurrent.close()
    await active
    expect(gc.stats().process).toEqual({
      epoch: prior.epoch,
      batches: prior.batches + 1,
      sent: prior.sent + 5,
      confirmed: prior.confirmed + 5,
    })
    replaceOnLastSend = false
    expect(removed).toHaveLength(220)
    expect(gc.stats().last?.summary).toMatchObject({ state: 'stopped', reason: 'cancelled', confirmed: 5 })
    expect(existsSync(pending)).toBeFalse()
    lost = true
    await tick(300000)
    expect(removed).toHaveLength(221)
    expect(gc.status().state).toBe('blocked')
    await tick(600000)
    expect(removed).toHaveLength(221)
    expect(existsSync(pending)).toBeTrue()
    expect(new Set(removed).size).toBe(221)
  } finally {
    gc.close()
    db.close()
    rmSync(peerRoot, { recursive: true })
    for (const p of [pending, `${config}/opencode-subagent-gc.json`]) rmSync(p, { force: true })
  }
}, 15000)
