import { expect, test } from 'bun:test'
import { indexedFixture } from './fixture.ts'
import { batch, candidates, recheck } from '../src/reader.ts'

const directory = '/lab/work'

test('indexed pages exclude foreign rows without losing local rows at the cursor', () => {
  const db = indexedFixture()
  try {
    const ids = Array.from({ length: 101 }, (_, i) => `a${String(i).padStart(3, '0')}`)
    for (const id of ids) db.run("insert into session_v2(id,parent_id,doorbell) values(?,'p',1)", [id])
    db.exec(`insert into session_v2(id,parent_id,directory) values('0-dir','p','/lab/other');
      insert into session_v2(id,parent_id,workspace_id) values('a098x','p',''),('a099x','p','remote');
      insert into session_v2(id,parent_id) values('0-root',null),('z-leaf','z-a'),('z-a','z-b'),('z-b','z-a');
      pragma query_only=on`)
    const first = batch(db, { directory, after: null }, 350)
    expect(first.items.map((i) => i.childID)).toEqual(ids.slice(0, 100))
    expect(first.items.every((i) => i.reason === 'busy')).toBeTrue()
    expect(first.next).toBe('a099')
    const second = batch(db, { directory, after: first.next }, 350)
    expect(second.next).toBeNull()
    expect(second.items.map((i) => [i.childID, i.decision, i.reason])).toEqual([
      ['a100', 'hold', 'busy'],
      ['c', 'candidate', 'failure'],
      ['z-a', 'hold', 'relation'],
      ['z-b', 'hold', 'relation'],
      ['z-leaf', 'hold', 'relation'],
    ])
    for (const [after, page] of [
      [null, first],
      [first.next, second],
    ] as const) {
      const rows = candidates(db, directory, after, 350)
      expect(rows.map((r) => r.childID)).toEqual(page.items.map((i) => i.childID))
      expect(rows.filter((r) => r.candidate).map((r) => r.childID)).toEqual(after ? ['c'] : [])
    }
  } finally {
    db.close()
  }
})

test('indexed recheck rejects changes to the target and distant ancestors', () => {
  const db = indexedFixture()
  try {
    db.exec(`insert into session_v2(id,parent_id) values('g','root'),('root',null);
      update session_v2 set parent_id='g' where id='p'; pragma query_only=on`)
    const target = () => candidates(db, directory, null, 350).find((r) => r.childID === 'c')
    const preview = () => batch(db, { directory, after: null, ids: ['c'] }, 350).items.at(0)
    const c = target()?.candidate
    if (!c) throw Error('missing control candidate')
    expect(preview()?.decision).toBe('candidate')
    expect(recheck(db, directory, c, false, 350)).toBe('ok')
    for (const [change, reason] of [
      ["workspace_id='' where id='c'", undefined],
      ["workspace_id='' where id='g'", 'relation'],
      ["project_id='other' where id='root'", 'relation'],
      ["directory='/lab/other' where id='g'", 'relation'],
      ["parent_id='missing' where id='g'", 'relation'],
      ["parent_id='p' where id='g'", 'relation'],
      ["doorbell=1 where id='root'", 'failure'],
    ] as const) {
      db.exec(
        `pragma query_only=off; savepoint change; update session_v2 set ${change}; pragma query_only=on`,
      )
      if (reason === undefined) {
        expect(preview(), change).toBeUndefined()
        expect(target(), change).toBeUndefined()
      } else {
        expect(preview()?.reason, change).toBe(reason)
        expect(target(), change).toEqual(
          reason === 'failure' ? { childID: 'c', ancestorBusy: true } : { childID: 'c' },
        )
      }
      expect(recheck(db, directory, c, false, 350), change).toBe('skip')
      db.exec('pragma query_only=off; rollback to change; release change; pragma query_only=on')
      expect(recheck(db, directory, c, false, 350), change).toBe('ok')
    }
  } finally {
    db.close()
  }
})
