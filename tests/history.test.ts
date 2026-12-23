import { expect, test } from 'bun:test'
import { batch, candidates, openReader, recheck } from '../src/reader.ts'
import { delivery, indexedFixture } from './fixture.ts'

const directory = '/lab/work'

function history() {
  const host = indexedFixture()
  host.transaction(() => {
    for (let i = 1; i <= 200; i++) {
      const id = 'd' + String(i).padStart(3, '0')
      host.run("insert into session_v2(id,parent_id) values(?,'p')", [id])
      host.run(`insert into session_message values(?,1,'idle',200,'{"outcome":"failed"}')`, [id])
      host.run("insert into session_message values('p',?,'synthetic',300,?)", [i + 1, delivery(id)])
    }
  })()
  const { db } = openReader()
  let reads = 0
  const query = db.query.bind(db)
  db.query = ((sql: string) => {
    const stmt = query(sql)
    if (!sql.includes('from session_message') || !stmt.columnNames.includes('evidence')) return stmt
    const iterate = stmt.iterate.bind(stmt)
    return {
      *iterate(...args: string[]) {
        for (const row of iterate(...args)) {
          reads++
          yield row
        }
      },
    }
  }) as typeof db.query
  return {
    host,
    db,
    reads: () => reads,
    close: () => {
      db.close()
      host.close()
    },
  }
}

test('preview reuses the same parent history across unchanged pages only', () => {
  const { db, reads, close } = history()
  try {
    let after: string | null = null
    let count = 0
    do {
      const page = batch(db, { directory, after }, 350)
      expect(page.items.every((i) => i.decision === 'candidate')).toBeTrue()
      count += page.items.length
      after = page.next
    } while (after)
    expect(count).toBe(201)
    expect(reads()).toBe(201)
    const target = candidates(db, directory, null, 350)[0].candidate!
    expect(recheck(db, directory, target, false, 350)).toBe('ok')
    expect(reads()).toBe(603)
  } finally {
    close()
  }
})

test('preview bypasses reuse for targeted reads, fractional clocks and unmanaged connections', () => {
  const { host, db, reads, close } = history()
  try {
    for (const options of [
      { ids: ['d100'], now: 350 },
      { ids: undefined, now: 350.5 },
    ]) {
      const { next } = batch(db, { directory, after: null }, 350)
      const before = reads()
      const page = batch(db, { directory, after: next, ids: options.ids }, options.now)
      expect(page.items[0].childID).toBe('d100')
      expect(reads() - before).toBe(101)
    }
    // On a writable connection data_version does not track its own edits.
    host.exec('pragma query_only=on')
    const first = batch(host, { directory, after: null }, 350)
    host.exec(
      "pragma query_only=off; update session_message set data='{}' where session_id='p' and seq=201; pragma query_only=on",
    )
    expect(batch(host, { directory, after: first.next }, 350).items[0].reason).toBe('notice')
  } finally {
    close()
  }
})

test('switching directories resets the preview budget even with a matching cursor', () => {
  const { host, db, reads, close } = history()
  const other = '/lab/other'
  try {
    host.transaction(() => {
      for (let i = 202; i <= 4096; i++)
        host.run("insert into session_message values('p',?,'synthetic',300,?)", [i, delivery('other')])
      host.run("insert into session_v2(id,directory) values('q',?)", [other])
      for (let i = 1; i <= 101; i++) {
        const child = 'z' + String(i).padStart(3, '0')
        host.run("insert into session_v2(id,directory,parent_id) values(?,?,'q')", [child, other])
        host.run(`insert into session_message values(?,1,'idle',200,'{"outcome":"failed"}')`, [child])
        host.run("insert into session_message values('q',?,'synthetic',300,?)", [i, delivery(child)])
      }
    })()
    const first = batch(db, { directory, after: null }, 350)
    expect(reads()).toBe(4096)
    const page = batch(db, { directory: other, after: first.next }, 350)
    expect(page.next).toBe('z100')
    const before = reads()
    const tail = batch(db, { directory: other, after: page.next }, 350)
    expect(tail.items[0]).toMatchObject({ childID: 'z101', decision: 'candidate' })
    expect(reads() - before).toBe(0)
  } finally {
    close()
  }
})

test('a committed edit at the same sequence invalidates the preview evidence', () => {
  const { host, db, close } = history()
  try {
    const first = batch(db, { directory, after: null }, 350)
    host.exec(`update session_message set data='{}' where session_id='p' and seq=201`)
    const second = batch(db, { directory, after: first.next }, 350)
    expect(second.items).toHaveLength(100)
    expect(second.items.every((i) => i.reason === 'notice')).toBeTrue()
  } finally {
    close()
  }
})

test('preview boundaries do not consume unverified rows, stale timestamps or queued reports', () => {
  const { host, db, reads, close } = history()
  try {
    const first = () => batch(db, { directory, after: null }, 350).next
    const second = (after: string | null, now = 350) => batch(db, { directory, after }, now).items
    host.run("insert into session_message values('p',202,'synthetic',340,?)", [
      JSON.stringify({
        time: { created: 340 },
        text: 'The server restarted while you were working. Continue from where you left off without repeating completed work.',
        description: 'Continuing after restart',
        metadata: { notice: 'restart' },
      }),
    ])
    expect(second(first(), 330)[0].reason).toBe('notice')
    const cursor = first()
    const before = reads()
    first()
    expect(reads()).toBeGreaterThan(before)
    host.run("insert into session_inbox values('p','synthetic',?)", [delivery('d100')])
    expect(second(cursor)[0].reason).toBe('busy')
    host.exec(
      `delete from session_inbox; update session_message set data='{}' where session_id='p' and seq=150`,
    )
    const items = second(first())
    expect(items[0].reason).toBe('notice')
    expect(items.at(-1)?.reason).toBe('failure')
  } finally {
    close()
  }
})

test('preview continues beyond the retained prefix without losing or doubling receipts', () => {
  const { host, db, reads, close } = history()
  try {
    host.transaction(() => {
      for (let i = 202; i <= 4400; i++)
        host.run("insert into session_message values('p',?,'synthetic',300,?)", [i, delivery('other')])
      host.run(`insert into session_message values('d100',0,'idle',100,'{"outcome":"failed"}')`)
    })()
    const first = batch(db, { directory, after: null }, 350)
    expect(reads()).toBe(4400)
    const second = batch(db, { directory, after: first.next }, 350)
    expect(reads() - 4400).toBe(4400 - 4096)
    expect(second.items[0].reason).toBe('notice')
    expect(second.items.slice(1).every((i) => i.reason === 'failure')).toBeTrue()
  } finally {
    close()
  }
})

test('preview retains at most 64 parents across pages', () => {
  const { host, db, reads, close } = history()
  try {
    // c belongs to the original parent. The 64 new parents span both pages.
    host.transaction(() => {
      for (let i = 1; i <= 64; i++) {
        const parent = `p${i}`
        host.run('insert into session_v2(id) values(?)', [parent])
        for (const seq of [1, 2]) {
          const child = 'd' + String(i + (seq - 1) * 100).padStart(3, '0')
          host.run('update session_v2 set parent_id=? where id=?', [parent, child])
          host.run("insert into session_message values(?,?,'synthetic',300,?)", [
            parent,
            seq,
            delivery(child),
          ])
        }
      }
    })()
    const first = batch(db, { directory, after: null }, 350)
    expect(reads()).toBe(201 + 64 * 2)
    const second = batch(db, { directory, after: first.next }, 350)
    expect(second.items).toHaveLength(100)
    expect(second.items.every((item) => item.decision === 'candidate')).toBeTrue()
    // Only the last parent has to fetch the newer report again.
    expect(reads()).toBe(201 + 64 * 2 + 1)
  } finally {
    close()
  }
})

test('rechecks read fresh headers without forwarding unrelated result bodies', () => {
  const host = indexedFixture()
  const { db } = openReader()
  try {
    const data = JSON.parse(delivery('other'))
    data.text = data.text.replace('description="test"', 'description="\u6d4b\u8bd5"')
    data.text += 'PRIVATE_BODY_SENTINEL'.repeat(200)
    host.run("insert into session_message values('p',2,'synthetic',310,?)", [JSON.stringify(data)])
    const target = candidates(db, directory, null, 350)[0].candidate!
    const evidence: string[] = []
    const query = db.query.bind(db)
    db.query = ((sql: string) => {
      const stmt = query(sql)
      if (!sql.includes('from session_message') || !stmt.columnNames.includes('evidence')) return stmt
      const iterate = stmt.iterate.bind(stmt)
      return {
        *iterate(...args: string[]) {
          for (const row of iterate(...args)) {
            evidence.push((row as { evidence: string }).evidence)
            yield row
          }
        },
      }
    }) as typeof db.query
    const metrics = { historyRows: 0, historyBytes: 0 }
    expect(recheck(db, directory, target, false, 350, metrics)).toBe('ok')
    expect(evidence).toHaveLength(2)
    expect(metrics.historyBytes).toBe(evidence.reduce((n, text) => n + Buffer.byteLength(text), 0))
    expect(evidence[0]).toContain('sessionID')
    expect(evidence[0]).not.toContain('PRIVATE_BODY_SENTINEL')
    host.run("update session_message set data='{}' where session_id='p' and seq=2")
    expect(recheck(db, directory, target, false, 350)).toBe('skip')
    expect(candidates(db, directory, null, 350)[0]).toEqual({ childID: 'c', noticeHold: true })
  } finally {
    db.close()
    host.close()
  }
})
