import { expect, test } from 'bun:test'
import { fixture, delivery } from './fixture.ts'
import { batch, candidates, recheck, type Candidate } from '../src/reader.ts'

function reading<T>(db: ReturnType<typeof fixture>, fn: () => T): T {
  db.exec('pragma query_only=on')
  try {
    return fn()
  } finally {
    db.exec('pragma query_only=off')
  }
}

function spy(db: ReturnType<typeof fixture>) {
  // Count projections rather than matching SQL aliases or formatting.
  const queries = { ancestors: 0, notices: 0 }
  const proxy = new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target)
      if (prop === 'query')
        return (sql: string) => {
          const statement = target.query(sql)
          const columns = statement.columnNames
          if (columns.includes('parent_id') && columns.includes('suspended')) queries.ancestors++
          if (columns.includes('evidence')) queries.notices++
          return statement
        }
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as ReturnType<typeof fixture>
  return { db: proxy, queries }
}

function sample(db: ReturnType<typeof fixture>, fn: () => void) {
  db.exec('savepoint sample')
  try {
    fn()
  } finally {
    db.exec('rollback to sample; release sample')
  }
}

function candidateOf(db: ReturnType<typeof fixture>, now = 350): Candidate {
  return reading(db, () => {
    const row = candidates(db, '/lab/work', null, now).find((r) => r.childID === 'c')
    if (!row?.candidate) throw Error('missing candidate')
    return row.candidate
  })
}

test('ancestor busy spans layers, all occupancy signals, dedupes per parent and skips notice scans', () => {
  const db = fixture()
  try {
    db.exec(`insert into session_v2(id,parent_id) values('g',null),('b','p'),('d','p');
      update session_v2 set parent_id='g' where id='p';`)
    const signals: Array<[string, string]> = [
      ['suspended', "update session_v2 set time_suspended=1 where id='g'"],
      ['compacting', "update session_v2 set time_compacting=1 where id='g'"],
      ['doorbell', "update session_v2 set doorbell=1 where id='g'"],
      ['retry', "update session_v2 set resume_attempts=1 where id='g'"],
      ['inbox', "insert into session_inbox values('g','user',null)"],
      ['job', "insert into job values('g',null)"],
      ['child job', "insert into job values(null,'g')"],
    ]
    const baseline = spy(db)
    reading(db, () => candidates(baseline.db, '/lab/work', null, 350))
    expect(baseline.queries).toEqual({ ancestors: 2, notices: 2 })
    const check = (name: string, sql: string, depth: number) =>
      sample(db, () => {
        db.exec(sql)
        const { db: observed, queries } = spy(db)
        const rows = reading(db, () => candidates(observed, '/lab/work', null, 350))
        expect(rows, name).toEqual([
          { childID: 'b', ancestorBusy: true },
          { childID: 'c', ancestorBusy: true },
          { childID: 'd', ancestorBusy: true },
          { childID: 'p' },
        ])
        expect(queries, name).toEqual({ ancestors: depth, notices: 0 })
      })
    for (const [name, sql] of signals) {
      check(`grandparent ${name}`, sql, 2)
      check(`parent ${name}`, sql.replace("'g'", "'p'"), 1)
    }
    check(
      'both busy',
      "update session_v2 set doorbell=1 where id='p'; insert into session_inbox values('g','user',null)",
      1,
    )
  } finally {
    db.close()
  }
})

test('only related rows vetoed by a busy ancestor are marked; other rows stay plain', () => {
  const db = fixture()
  try {
    db.exec(
      `insert into session_v2(id,parent_id) values('d','missing'),('b','p');
      update session_v2 set doorbell=1 where id='b';
      update session_v2 set idle_outcome='succeeded' where id='c';
      update session_message set data='{"outcome":"succeeded"}' where session_id='c';
      update session_message set data=? where session_id='p';`.replace(
        '?',
        `'${delivery('c', 'completed')}'`,
      ),
    )
    const { db: observed, queries } = spy(db)
    const calm = reading(db, () => candidates(observed, '/lab/work', null, 350))
    expect(calm).toEqual([{ childID: 'b' }, { childID: 'c' }, { childID: 'd' }])
    expect(calm.every((r) => !('ancestorBusy' in r))).toBeTrue()
    expect(queries.notices).toBe(2)

    db.exec("update session_v2 set doorbell=1 where id='p'")
    const { db: busy, queries: busyQueries } = spy(db)
    const blocked = reading(db, () => candidates(busy, '/lab/work', null, 350))
    expect(blocked).toEqual([
      { childID: 'b', ancestorBusy: true },
      { childID: 'c', ancestorBusy: true },
      { childID: 'd' },
    ])
    expect(busyQueries.notices).toBe(0)
  } finally {
    db.close()
  }
})

test('cross-page state changes are re-evaluated on every page', () => {
  const db = fixture()
  try {
    db.transaction(() => {
      for (let i = 0; i < 99; i++)
        db.run("insert into session_v2(id,parent_id) values(?,'p')", [`a${String(i).padStart(3, '0')}`])
      db.exec("insert into session_v2(id,parent_id) values('b','p')")
    })()
    db.exec("update session_v2 set doorbell=1 where id='p'")
    const first = reading(db, () => candidates(db, '/lab/work', null, 350))
    expect(first).toHaveLength(100)
    expect(first.map((r) => r.childID)).toEqual([
      ...Array.from({ length: 99 }, (_, i) => `a${String(i).padStart(3, '0')}`),
      'b',
    ])
    expect(first.every((r) => r.ancestorBusy === true && !r.candidate)).toBeTrue()

    db.exec("update session_v2 set doorbell=0 where id='p'")
    const recovered = reading(db, () => candidates(db, '/lab/work', 'b', 350))
    expect(recovered).toHaveLength(1)
    expect(recovered[0].childID).toBe('c')
    expect(recovered[0].ancestorBusy).toBeUndefined()
    expect(recovered[0].candidate).toMatchObject({ childID: 'c', parent: 'p', noticeSeq: 1 })

    db.exec("update session_v2 set time_compacting=1 where id='p'")
    const occupied = reading(db, () => candidates(db, '/lab/work', 'b', 350))
    expect(occupied).toEqual([{ childID: 'c', ancestorBusy: true }])
  } finally {
    db.close()
  }
})

test('preview and final recheck keep their existing semantics', () => {
  const db = fixture()
  try {
    const c = candidateOf(db)
    db.exec("update session_v2 set doorbell=1 where id='p'")
    const { db: previewDb, queries } = spy(db)
    const preview = reading(db, () => batch(previewDb, { directory: '/lab/work', after: null }, 350))
    expect(preview.items[0]).toMatchObject({ childID: 'c', decision: 'candidate', reason: 'failure' })
    expect(preview.items[0]).not.toHaveProperty('ancestorBusy')
    expect(queries.notices).toBe(2)

    expect(reading(db, () => recheck(db, '/lab/work', c, false, 350))).toBe('skip')
    db.exec("update session_v2 set doorbell=0 where id='p'")
    expect(reading(db, () => recheck(db, '/lab/work', c, false, 350))).toBe('ok')
    db.exec("update session_v2 set time_suspended=1 where id='p'")
    expect(reading(db, () => recheck(db, '/lab/work', c, false, 350))).toBe('skip')
    db.exec("update session_v2 set time_suspended=null where id='p'")
    expect(reading(db, () => recheck(db, '/lab/work', c, false, 350))).toBe('ok')
    expect(reading(db, () => recheck(db, '/lab/work', { ...c, stamp: 'changed' }, false, 350))).toBe('skip')
  } finally {
    db.close()
  }
})

test('damaged relations stay protected and unknown ancestry stops the batch', () => {
  const db = fixture()
  try {
    sample(db, () => {
      db.exec(`insert into session_v2(id,parent_id) values('d','missing'),('x','y'),('y','x')`)
      const rows = reading(db, () => candidates(db, '/lab/work', null, 350))
      expect(rows).toEqual([
        { childID: 'c', candidate: expect.any(Object) },
        { childID: 'd' },
        { childID: 'x' },
        { childID: 'y' },
      ])
    })
    sample(db, () => {
      db.transaction(() => {
        db.exec("insert into session_v2(id,parent_id) values('r0000',null)")
        for (let i = 1; i <= 1000; i++)
          db.run('insert into session_v2(id,parent_id) values(?,?)', [
            `r${String(i).padStart(4, '0')}`,
            `r${String(i - 1).padStart(4, '0')}`,
          ])
        db.exec("insert into session_v2(id,parent_id) values('a','r1000')")
      })()
      expect(() => reading(db, () => candidates(db, '/lab/work', null, 350))).toThrow()
    })
  } finally {
    db.close()
  }
})
