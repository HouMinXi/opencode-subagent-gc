import { expect, test } from 'bun:test'
import { fixture, delivery } from './fixture.ts'
import { batch, candidates, confirmed, quiet, recheck, type Candidate } from '../src/reader.ts'

function reading<T>(db: ReturnType<typeof fixture>, fn: () => T): T {
  db.exec('pragma query_only=on')
  try {
    return fn()
  } finally {
    db.exec('pragma query_only=off')
  }
}

function candidateOf(db: ReturnType<typeof fixture>, now = 350): Candidate {
  return reading(db, () => {
    const row = candidates(db, '/lab/work', null, now).find((r) => r.childID === 'c')
    if (!row?.candidate) throw Error('missing candidate')
    return row.candidate
  })
}

function sample(db: ReturnType<typeof fixture>, fn: () => void) {
  db.exec('savepoint sample')
  try {
    fn()
  } finally {
    db.exec('rollback to sample; release sample')
  }
}

test('candidates lists every processed row up to 100 and only attaches candidate evidence', () => {
  const db = fixture()
  try {
    db.exec(`insert into session_v2(id,parent_id) values('d','missing');
      insert into session_v2(id,parent_id) values('b','p');
      update session_v2 set doorbell=1 where id='b';`)
    const rows = reading(db, () => candidates(db, '/lab/work', null, 350))
    expect(rows.map((r) => r.childID)).toEqual(['b', 'c', 'd'])
    expect(rows[0]).toEqual({ childID: 'b' })
    expect(Object.keys(rows[0])).toEqual(['childID'])
    expect(rows[1].candidate).toMatchObject({
      childID: 'c',
      parent: 'p',
      projectID: 'p',
      noticeSeq: 1,
    })
    expect(typeof rows[1].candidate!.stamp).toBe('string')
    expect(rows[1].candidate!.stamp.length).toBeGreaterThan(16)
    expect(rows[2]).toEqual({ childID: 'd' })
    expect('candidate' in rows[2]).toBeFalse()

    const page = reading(db, () => batch(db, { directory: '/lab/work', after: null }, 350))
    expect(Object.keys(page.items[0]).sort()).toEqual(
      ['childID', 'decision', 'dueAt', 'fork', 'observedAt', 'parent', 'reason'].sort(),
    )
    expect(page.items[0]).not.toHaveProperty('stamp')
    expect(page.items[0]).not.toHaveProperty('noticeSeq')
    expect(page.items[0]).not.toHaveProperty('projectID')
  } finally {
    db.close()
  }
})

test('candidates pages ascending without filtering noncandidates', () => {
  const db = fixture()
  try {
    db.transaction(() => {
      for (let i = 0; i < 105; i++)
        db.run("insert into session_v2(id,parent_id) values(?,'p')", [`x${String(i).padStart(3, '0')}`])
    })()
    const first = reading(db, () => candidates(db, '/lab/work', null, 350))
    expect(first).toHaveLength(100)
    const ids = first.map((r) => r.childID)
    expect(ids).toEqual([...ids].sort())
    const second = reading(db, () => candidates(db, '/lab/work', ids.at(-1)!, 350))
    expect(second).toHaveLength(6)
    expect(second.map((r) => r.childID)).toEqual(
      Array.from({ length: 6 }, (_, i) => `x${String(i + 99).padStart(3, '0')}`),
    )
    expect(first.some((r) => r.childID === 'c' && r.candidate)).toBeTrue()
  } finally {
    db.close()
  }
})

test('candidates reuses wait and due-time decisions', () => {
  const db = fixture()
  try {
    db.exec(
      `update session_v2 set idle_outcome='succeeded' where id='c';
      update session_message set data='{"outcome":"succeeded"}' where session_id='c';
      update session_message set data=? where session_id='p';`.replace(
        '?',
        `'${delivery('c', 'completed')}'`,
      ),
    )
    const early = reading(db, () => candidates(db, '/lab/work', null, 350).find((r) => r.childID === 'c'))
    expect(early).toEqual({ childID: 'c' })
    const due = reading(db, () => candidates(db, '/lab/work', null, 3_600_300).find((r) => r.childID === 'c'))
    expect(due?.candidate).toMatchObject({ childID: 'c', parent: 'p', noticeSeq: 1 })
  } finally {
    db.close()
  }
})

test('stamp binds identities and times including latest notice but not message contents', () => {
  const db = fixture()
  try {
    const now = 4_000_000
    const base = candidateOf(db, now)
    const changes: Array<[string, string]> = [
      ['updated time', "update session_v2 set time_updated=202 where id='c'"],
      ['busy time', "update session_v2 set time_busy=101 where id='c'"],
      [
        'idle time',
        "update session_v2 set time_idle=201 where id='c'; update session_message set time_created=201 where session_id='c' and seq=1",
      ],
      ['last message seq', "update session_message set seq=5 where session_id='c' and seq=1"],
      ['project identity', "update session_v2 set project_id='q' where id in ('p','c')"],
      [
        'parent identity',
        "update session_v2 set id='p2' where id='p'; update session_v2 set parent_id='p2' where id='c'; update session_message set session_id='p2' where session_id='p'",
      ],
      ['notice time', "update session_message set time_created=301 where session_id='p' and seq=1"],
      [
        'notice state',
        "update session_v2 set idle_outcome='succeeded' where id='c'; update session_message set data='{\"outcome\":\"succeeded\"}' where session_id='c'; update session_message set data=? where session_id='p' and seq=1".replace(
          '?',
          `'${delivery('c', 'completed')}'`,
        ),
      ],
    ]
    for (const [name, sql] of changes) {
      sample(db, () => {
        db.exec(sql)
        const next = candidateOf(db, now)
        expect(next.stamp, name).not.toBe(base.stamp)
      })
    }
    sample(db, () => {
      db.run("insert into session_message values('p',2,'synthetic',320,?)", [delivery('c')])
      const next = candidateOf(db, now)
      expect(next.noticeSeq).toBe(2)
      expect(next.stamp).not.toBe(base.stamp)
    })
    sample(db, () => {
      const data = JSON.parse(delivery('c'))
      data.text = data.text.replace('description="test"', 'description="edited"') + '\nchanged body'
      db.run("update session_message set data=? where session_id='p' and seq=1", [JSON.stringify(data)])
      const next = candidateOf(db, now)
      expect(next.noticeSeq).toBe(1)
      expect(next.stamp).toBe(base.stamp)
    })
  } finally {
    db.close()
  }
})

test('recheck accepts a fresh candidate and skips any bound change', () => {
  const db = fixture()
  try {
    const c = candidateOf(db)
    expect(reading(db, () => recheck(db, '/lab/work', c, false, 350))).toBe('ok')
    const changes: Array<[string, string]> = [
      ['updated', "update session_v2 set time_updated=202 where id='c'"],
      ['busy time', "update session_v2 set time_busy=101 where id='c'"],
      ['idle time', "update session_v2 set time_idle=201 where id='c'"],
      ['new idle turn', "insert into session_message values('c',2,'idle',210,'{\"outcome\":\"failed\"}')"],
      ['new notice', `insert into session_message values('p',2,'synthetic',320,'${delivery('c')}')`],
      ['notice time', "update session_message set time_created=301 where session_id='p' and seq=1"],
      ['moved directory', "update session_v2 set directory='/other' where id='c'"],
      ['changed project', "update session_v2 set project_id='q' where id='c'"],
      ['changed parent', "update session_v2 set parent_id='missing' where id='c'"],
      ['parent moved', "update session_v2 set directory='/other' where id='p'"],
      ['new child', "insert into session_v2(id,parent_id) values('d','c')"],
      ['workspace', "update session_v2 set workspace_id='remote' where id='c'"],
      ['fork', "update session_v2 set fork_session_id='p' where id='c'"],
      ['target busy', "update session_v2 set doorbell=1 where id='c'"],
      ['target inbox', "insert into session_inbox values('c','user',null)"],
      ['target job', "insert into job values('c',null)"],
      ['parent suspended', "update session_v2 set time_suspended=1 where id='p'"],
      ['parent compacting', "update session_v2 set time_compacting=1 where id='p'"],
      ['parent doorbell', "update session_v2 set doorbell=1 where id='p'"],
      ['parent retry', "update session_v2 set resume_attempts=1 where id='p'"],
      ['parent inbox', "insert into session_inbox values('p','user',null)"],
      ['parent job', "insert into job values('p',null)"],
      ['parent child job', "insert into job values(null,'p')"],
    ]
    for (const [name, sql] of changes) {
      sample(db, () => {
        db.exec(sql)
        expect(
          reading(db, () => recheck(db, '/lab/work', c, false, 350)),
          name,
        ).toBe('skip')
      })
    }
    sample(db, () => {
      db.exec(
        "insert into session_v2(id,parent_id) values('g',null); update session_v2 set parent_id='g' where id='p'",
      )
      expect(reading(db, () => recheck(db, '/lab/work', c, false, 350))).toBe('ok')
      db.exec("update session_v2 set time_compacting=1 where id='g'")
      expect(reading(db, () => recheck(db, '/lab/work', c, false, 350))).toBe('skip')
    })
    expect(reading(db, () => recheck(db, '/lab/work', { ...c, stamp: 'bad' }, false, 350))).toBe('skip')
    expect(reading(db, () => recheck(db, '/lab/work', { ...c, noticeSeq: 9 }, false, 350))).toBe('skip')
    expect(reading(db, () => recheck(db, '/lab/work', { ...c, parent: 'other' }, false, 350))).toBe('skip')
    expect(() => reading(db, () => recheck(db, '/lab/work', c, false, 350))).not.toThrow()
  } finally {
    db.close()
  }
})

test('recheck maintenance refuses any global occupancy or pending record', () => {
  const db = fixture()
  try {
    const c = candidateOf(db)
    expect(reading(db, () => recheck(db, '/lab/work', c, true, 350))).toBe('ok')
    const occupied: Array<[string, string]> = [
      ['suspended', "update session_v2 set time_suspended=1 where id='p'"],
      ['compacting', "update session_v2 set time_compacting=1 where id='p'"],
      ['doorbell', "update session_v2 set doorbell=1 where id='p'"],
      ['retry', "update session_v2 set resume_attempts=1 where id='p'"],
      ['inbox', "insert into session_inbox values('p','user',null)"],
      ['pending delivery', `insert into session_inbox values('p','synthetic','${delivery('c')}')`],
      ['job', "insert into job values('p',null)"],
      ['automation', "insert into automation values('p')"],
    ]
    for (const [name, sql] of occupied) {
      sample(db, () => {
        db.exec(sql)
        expect(
          reading(db, () => recheck(db, '/lab/work', c, true, 350)),
          name,
        ).toBe('occupied')
        if (name !== 'automation')
          expect(
            reading(db, () => recheck(db, '/lab/work', c, false, 350)),
            name,
          ).toBe('skip')
      })
    }
    sample(db, () => {
      db.exec(
        "insert into session_v2(id,parent_id) values('u',null); update session_v2 set time_suspended=1 where id='u'",
      )
      expect(reading(db, () => recheck(db, '/lab/work', c, true, 350))).toBe('occupied')
      expect(reading(db, () => recheck(db, '/lab/work', c, false, 350))).toBe('ok')
    })
  } finally {
    db.close()
  }
})

test('recheck fails closed when schema or connection cannot be verified', () => {
  const db = fixture()
  try {
    const c = candidateOf(db)
    db.exec('pragma query_only=off')
    expect(() => recheck(db, '/lab/work', c, false, 350)).toThrow()
    expect(() => quiet(db)).toThrow()
  } finally {
    db.close()
  }
})

test('confirmed requires target absent while parent and original receipt remain', () => {
  const db = fixture()
  try {
    const c = candidateOf(db)
    expect(reading(db, () => confirmed(db, '/lab/work', c))).toBeFalse()
    sample(db, () => {
      db.exec("delete from session_v2 where id='c'")
      expect(reading(db, () => confirmed(db, '/lab/work', c))).toBeTrue()
      db.exec("delete from session_message where session_id='p' and seq=1")
      expect(reading(db, () => confirmed(db, '/lab/work', c))).toBeFalse()
    })
    sample(db, () => {
      db.exec("delete from session_v2 where id='c'; delete from session_v2 where id='p'")
      expect(reading(db, () => confirmed(db, '/lab/work', c))).toBeFalse()
    })
    for (const data of [
      delivery('sibling'),
      delivery('c', 'completed'),
      delivery('c').replace('kind=', 'bad='),
      '{}',
      JSON.stringify({
        metadata: { source: 'subagent', childID: 'c', state: 'completed' },
        text: delivery('c'),
      }),
    ]) {
      sample(db, () => {
        db.exec("delete from session_v2 where id='c'")
        db.run("update session_message set data=? where session_id='p' and seq=1", [data])
        expect(
          reading(db, () => confirmed(db, '/lab/work', c)),
          data,
        ).toBeFalse()
      })
    }
    for (const sql of [
      "update session_v2 set directory='/other' where id='p'",
      "update session_v2 set project_id='q' where id='p'",
    ]) {
      sample(db, () => {
        db.exec("delete from session_v2 where id='c'")
        db.exec(sql)
        expect(
          reading(db, () => confirmed(db, '/lab/work', c)),
          sql,
        ).toBeFalse()
      })
    }
    db.exec('pragma query_only=off')
    expect(confirmed(db, '/lab/work', c)).toBeFalse()
  } finally {
    db.close()
  }
})

test('quiet reports global occupancy, inbox, job and automation records', () => {
  const db = fixture()
  try {
    expect(reading(db, () => quiet(db))).toBeTrue()
    const busy: Array<[string, string]> = [
      ['doorbell', "update session_v2 set doorbell=1 where id='c'"],
      ['retry', "update session_v2 set resume_attempts=1 where id='p'"],
      ['suspended', "update session_v2 set time_suspended=1 where id='c'"],
      ['compacting', "update session_v2 set time_compacting=1 where id='p'"],
      ['inbox', "insert into session_inbox values('p','user',null)"],
      ['pending delivery', `insert into session_inbox values('p','synthetic','${delivery('c')}')`],
      ['job', "insert into job values('p','c')"],
      ['automation', "insert into automation values('c')"],
    ]
    for (const [name, sql] of busy) {
      sample(db, () => {
        db.exec(sql)
        expect(
          reading(db, () => quiet(db)),
          name,
        ).toBeFalse()
      })
    }
  } finally {
    db.close()
  }
})
