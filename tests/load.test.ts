import { expect, test } from 'bun:test'
import { mkdirSync, rmSync } from 'node:fs'
import { fixture, delivery } from './fixture.ts'
import { candidates, confirmed, quiet, recheck } from '../src/reader.ts'
import { hasPending, reserve } from '../src/permit.ts'
import { sweep, type Mode, type Ops, type Summary } from '../src/sweep.ts'

const directory = '/lab/work'
const pending = '/lab/home/.config/opencode-subagent-gc.pending'
const now = 3_600_300
const sizes = [100, 500, 1000] as const
type State = 'idle' | 'mixed' | 'busy'
type ParentCounts = { belongs: number; prepared: number; recheck: number; remove: number; confirmed: number }

function parentOf(childID: string, n: number) {
  return Number(childID.slice(1)) < n / 2 ? 'p' : 'q'
}

function build(n: number, state: State) {
  const db = fixture()
  mkdirSync('/lab/home/.config', { recursive: true, mode: 0o700 })
  db.exec("delete from session_message; delete from session_v2 where id='c'")
  db.run("insert into session_v2(id,parent_id) values('q',null)")
  const seq: Record<string, number> = { p: 0, q: 0 }
  db.transaction(() => {
    for (let i = 0; i < n; i++) {
      const id = 's' + String(i).padStart(4, '0')
      const parent = i < n / 2 ? 'p' : 'q'
      db.run("insert into session_v2(id,parent_id,idle_outcome) values(?,?,'succeeded')", [id, parent])
      db.run('insert into session_message values(?,?,?,?,?)', [id, 1, 'idle', 200, '{"outcome":"succeeded"}'])
      seq[parent]++
      db.run('insert into session_message values(?,?,?,?,?)', [
        parent,
        seq[parent],
        'synthetic',
        300,
        delivery(id, 'completed'),
      ])
    }
  })()
  const busyP = state === 'busy' || state === 'mixed'
  const busyQ = state === 'busy'
  db.run("update session_v2 set doorbell=? where id='p'", [busyP ? 1 : 0])
  db.run("update session_v2 set doorbell=? where id='q'", [busyQ ? 1 : 0])
  db.exec('pragma query_only=on')
  return db
}

async function runScenario(n: number, state: State, mode: Mode) {
  const started = performance.now()
  const db = build(n, state)
  try {
    const busyParents = new Set<string>()
    if (state === 'busy' || state === 'mixed') busyParents.add('p')
    if (state === 'busy') busyParents.add('q')
    const idleParents = ['p', 'q'].filter((parent) => !busyParents.has(parent))
    const expectedRemoved = state === 'busy' ? 0 : state === 'mixed' ? n / 2 : n
    const expectedSkipped = n - expectedRemoved
    const counts = { page: 0, belongs: 0, prepared: 0, recheck: 0, remove: 0, confirmed: 0 }
    const byParent = new Map<string, ParentCounts>()
    for (const parent of ['p', 'q'])
      byParent.set(parent, { belongs: 0, prepared: 0, recheck: 0, remove: 0, confirmed: 0 })
    let busyRowsSeen = 0
    let busyRowsMarked = 0
    let idleRowsSeen = 0
    let idleRowsCandidate = 0
    const removed: string[] = []
    const ops: Ops = {
      allowed: () => true,
      pending: hasPending,
      quiet: async () => quiet(db),
      page: async (after) => {
        counts.page++
        const rows = candidates(db, directory, after, now)
        for (const row of rows) {
          const parent = parentOf(row.childID, n)
          if (busyParents.has(parent)) {
            busyRowsSeen++
            if (row.ancestorBusy === true && !row.candidate) busyRowsMarked++
          } else {
            idleRowsSeen++
            if (row.candidate) idleRowsCandidate++
          }
        }
        return rows
      },
      belongs: async (c) => {
        counts.belongs++
        byParent.get(c.parent)!.belongs++
        return true
      },
      reserve: (c) => {
        counts.prepared++
        byParent.get(c.parent)!.prepared++
        return reserve({
          childID: c.childID,
          parent: c.parent,
          noticeSeq: c.noticeSeq,
          preparedAt: Date.now(),
        })
      },
      recheck: async (c) => {
        counts.recheck++
        byParent.get(c.parent)!.recheck++
        return recheck(db, directory, c, mode === 'maintenance', now)
      },
      // The host deletion is simulated by removing the child rows. Confirmation
      // still runs the real reader check against the remaining parent receipt.
      remove: async (c) => {
        counts.remove++
        byParent.get(c.parent)!.remove++
        removed.push(c.childID)
        db.exec('pragma query_only=off')
        try {
          db.transaction(() => {
            db.run('delete from session_message where session_id=?', [c.childID])
            db.run('delete from session_v2 where id=?', [c.childID])
          })()
        } finally {
          db.exec('pragma query_only=on')
        }
      },
      confirmed: async (c) => {
        counts.confirmed++
        byParent.get(c.parent)!.confirmed++
        return confirmed(db, directory, c)
      },
    }
    const batches: Array<{ summary: Summary; after: string | null }> = []
    const cap = mode === 'auto' ? 5 : 50
    let after: string | null = null
    for (let index = 0; index < 1000; index++) {
      const progress: Summary[] = []
      const result = await sweep(mode, after, ops, (s) => progress.push(s), {
        callTimeoutMs: 10_000,
        deadlineMs: 60_000,
      })
      batches.push(result)
      expect(progress.length).toBeGreaterThan(0)
      expect(progress[0]).toMatchObject({
        state: 'running',
        mode,
        reason: 'none',
        examined: 0,
        skipped: 0,
        sent: 0,
        confirmed: 0,
        unknown: 0,
        more: true,
      })
      expect(progress.at(-1)).toEqual(result.summary)
      for (const s of progress) {
        expect(s.examined).toBe(s.skipped + s.sent)
        expect(s.unknown).toBe(s.sent - s.confirmed)
        expect(s.examined).toBeGreaterThanOrEqual(0)
        expect(s.skipped).toBeGreaterThanOrEqual(0)
        expect(s.sent).toBeGreaterThanOrEqual(0)
        expect(s.confirmed).toBeGreaterThanOrEqual(0)
        expect(s.unknown).toBeGreaterThanOrEqual(0)
      }
      for (let i = 1; i < progress.length; i++) {
        expect(progress[i].examined).toBeGreaterThanOrEqual(progress[i - 1].examined)
        expect(progress[i].skipped).toBeGreaterThanOrEqual(progress[i - 1].skipped)
        expect(progress[i].sent).toBeGreaterThanOrEqual(progress[i - 1].sent)
        expect(progress[i].confirmed).toBeGreaterThanOrEqual(progress[i - 1].confirmed)
      }
      expect(result.summary.sent).toBeLessThanOrEqual(cap)
      after = result.after
      if (!result.summary.more) break
      if (result.summary.state !== 'idle' || result.summary.reason !== 'none')
        throw Error(`unexpected stop: ${result.summary.state}/${result.summary.reason}`)
      if (index === 999) throw Error('did not drain')
    }
    const totals = batches.reduce(
      (acc, batch) => ({
        examined: acc.examined + batch.summary.examined,
        skipped: acc.skipped + batch.summary.skipped,
        sent: acc.sent + batch.summary.sent,
        confirmed: acc.confirmed + batch.summary.confirmed,
        unknown: acc.unknown + batch.summary.unknown,
      }),
      { examined: 0, skipped: 0, sent: 0, confirmed: 0, unknown: 0 },
    )
    const parents = db
      .query<{ id: string }, []>("select id from session_v2 where id in ('p','q') order by id")
      .all()
      .map((row) => row.id)
    const receipts = db
      .query<{ n: number }, []>(
        "select count(*) as n from session_message where session_id in ('p','q') and type='synthetic'",
      )
      .get()!.n
    const remaining = db
      .query<{ n: number }, []>("select count(*) as n from session_v2 where id like 's%'")
      .get()!.n
    const elapsedMs = Math.round(performance.now() - started)
    const expectedBatches = state === 'busy' ? (n === 1000 ? 2 : 1) : expectedRemoved / cap + 1
    console.log(
      JSON.stringify({
        n,
        state,
        mode,
        batches: batches.length,
        elapsedMs,
        prepared: counts.prepared,
        belongs: counts.belongs,
        recheck: counts.recheck,
        remove: counts.remove,
        confirmedCalls: counts.confirmed,
        examined: totals.examined,
        skipped: totals.skipped,
        sent: totals.sent,
        confirmed: totals.confirmed,
        unknown: totals.unknown,
        busyRowsSeen,
        busyRowsMarked,
        idleRowsSeen,
        idleRowsCandidate,
        remaining,
        parents,
        receipts,
        pending: hasPending(),
      }),
    )
    expect(hasPending()).toBeFalse()
    expect(batches.length).toBe(expectedBatches)
    expect(totals.examined).toBe(n)
    expect(totals.skipped).toBe(expectedSkipped)
    expect(totals.sent).toBe(expectedRemoved)
    expect(totals.confirmed).toBe(expectedRemoved)
    expect(totals.unknown).toBe(0)
    expect(counts.prepared, 'credentials must only be prepared for removable targets').toBe(expectedRemoved)
    expect(counts.belongs, 'host ownership checks must match removable targets').toBe(expectedRemoved)
    expect(counts.recheck, 'final rechecks must match removable targets').toBe(expectedRemoved)
    expect(counts.remove, 'host removals must match removable targets').toBe(expectedRemoved)
    expect(counts.confirmed, 'confirmations must match removable targets').toBe(expectedRemoved)
    expect(new Set(removed).size).toBe(expectedRemoved)
    expect(removed.every((id) => !busyParents.has(parentOf(id, n)))).toBeTrue()
    for (const parent of busyParents) {
      expect(byParent.get(parent), `busy parent ${parent} must be untouched`).toEqual({
        belongs: 0,
        prepared: 0,
        recheck: 0,
        remove: 0,
        confirmed: 0,
      })
    }
    for (const parent of idleParents) {
      expect(byParent.get(parent), `idle parent ${parent} must supply half the targets`).toEqual({
        belongs: n / 2,
        prepared: n / 2,
        recheck: n / 2,
        remove: n / 2,
        confirmed: n / 2,
      })
    }
    expect(busyRowsSeen).toBe(state === 'busy' ? n : state === 'mixed' ? n / 2 : 0)
    expect(busyRowsMarked, 'busy ancestors must be vetoed before receipt scans').toBe(busyRowsSeen)
    expect(idleRowsSeen).toBeGreaterThanOrEqual(expectedRemoved)
    expect(idleRowsCandidate).toBeGreaterThanOrEqual(expectedRemoved)
    expect(parents).toEqual(['p', 'q'])
    expect(receipts).toBe(n)
    expect(remaining).toBe(n - expectedRemoved)
  } finally {
    rmSync(pending, { force: true })
    db.close()
  }
}

for (const n of sizes) {
  test(`load auto idle ${n}`, () => runScenario(n, 'idle', 'auto'), 30_000)
  test(`load auto busy ${n}`, () => runScenario(n, 'busy', 'auto'), 30_000)
  test(`load auto mixed ${n}`, () => runScenario(n, 'mixed', 'auto'), 30_000)
  test(`load maintenance idle ${n}`, () => runScenario(n, 'idle', 'maintenance'), 30_000)
}
