import { expect, test } from 'bun:test'
import { fixture, delivery } from './fixture.ts'
import { batch } from '../src/reader.ts'

test('a single late report cannot cover two matching terminal outcomes', () => {
  const db = fixture()
  try {
    const read = () => {
      db.exec('pragma query_only=on')
      try {
        return batch(db, { directory: '/lab/work', after: null }, 4_000_000).items[0]
      } finally {
        db.exec('pragma query_only=off')
      }
    }
    for (const [outcome, state, reason] of [
      ['failed', 'error', 'failure'],
      ['succeeded', 'completed', 'success'],
      ['interrupted', 'cancelled', 'cancelled'],
    ]) {
      db.exec('savepoint turn')
      db.run("update session_v2 set idle_outcome=? where id='c'", [outcome])
      db.run("update session_message set data=? where session_id='c'", [JSON.stringify({ outcome })])
      db.run("update session_message set data=? where session_id='p'", [delivery('c', state)])
      expect(read().decision).toBe('candidate')
      db.run("insert into session_message values('c',0,'idle',80,?)", [JSON.stringify({ outcome })])
      expect(read()).toMatchObject({ decision: 'hold', reason: 'notice' })
      db.run("insert into session_message values('p',0,'synthetic',90,?)", [delivery('sibling', state)])
      expect(read().decision).toBe('hold')
      db.run("update session_message set data=? where session_id='p' and seq=0", [
        delivery('c', state).replace('kind=', 'bad='),
      ])
      expect(read().decision).toBe('hold')
      db.run("update session_message set data=? where session_id='p' and seq=0", [delivery('c', state)])
      expect(read()).toMatchObject({ decision: 'candidate', reason })
      db.run("insert into session_message values('c',-1,'idle',30,?)", [JSON.stringify({ outcome })])
      db.run("insert into session_message values('p',-1,'synthetic',40,?)", [delivery('c', state)])
      expect(read().decision).toBe('candidate')
      db.exec("update session_message set time_created=70 where session_id='p' and seq=0")
      expect(read().decision).toBe('hold')
      db.exec('rollback to turn; release turn')
    }
  } finally {
    db.close()
  }
})

test('independent vetoes and late delivery', () => {
  const db = fixture()
  try {
    const read = (now = 350) => {
      db.exec('pragma query_only=on')
      try {
        return batch(db, { directory: '/lab/work', after: null }, now).items.find((i) => i.childID === 'c')
      } finally {
        db.exec('pragma query_only=off')
      }
    }
    function check(sql: string, reason?: import('../src/policy.ts').Item['reason']) {
      db.exec('savepoint sample')
      try {
        db.exec(sql)
        if (reason) expect(read()?.reason, sql).toBe(reason)
        else expect(read()).toBeUndefined()
      } finally {
        db.exec('rollback to sample; release sample')
      }
    }
    expect(read()?.decision).toBe('candidate')
    for (const change of [
      "parent_id=''",
      "parent_id='missing'",
      "parent_id='c'",
      "project_id='other'",
      "fork_session_id='p'",
      "metadata='{}'",
      "revert='{}'",
      'time_archived=10',
    ])
      check(`update session_v2 set ${change} where id='c'`, 'relation')
    for (const change of [
      "workspace_id='remote'",
      "directory='elsewhere'",
      "parent_id='p'",
      "parent_id='c'",
      "fork_session_id='c'",
    ])
      check(`update session_v2 set ${change} where id='p'`, 'relation')
    check("insert into session_v2(id,parent_id) values('d','c')", 'relation')
    check("insert into automation values('c')", 'relation')
    for (const col of ['resume_attempts', 'doorbell', 'time_suspended', 'time_compacting'])
      check(`update session_v2 set ${col}=1 where id='c'`, 'busy')
    for (const change of [
      "job values('c',null)",
      "job values('p','c')",
      "session_inbox values('c','user',null)",
      `session_inbox values('p','synthetic','${delivery('c')}')`,
      `session_inbox values('p','synthetic','{')`,
      `session_inbox values('p','synthetic','{}')`,
      `session_inbox values('p','synthetic','{"metadata":{"childID":"c"}}')`,
      `session_inbox values('p','synthetic','{"metadata":{"source":"subagent"}}')`,
    ])
      check('insert into ' + change, 'busy')
    check(`insert into session_inbox values('p','synthetic','${delivery('sibling')}')`, 'failure')
    check(`insert into session_message values('p',2,'synthetic',330,'${delivery('c', 'running')}')`, 'notice')
    check("update session_message set session_id='other' where session_id='p'", 'notice')
    check("insert into session_message values('p',2,'synthetic',310,'{')", 'notice')
    check(
      `insert into session_message values('p',2,'synthetic',310,'{"metadata":{"childID":"c"}}')`,
      'notice',
    )
    check(
      `insert into session_message values('p',2,'synthetic',310,'{"metadata":{"source":"other"}}')`,
      'failure',
    )
    check("update session_message set data='{}' where session_id='p'", 'notice')
    check("update session_message set data='{}' where session_id='c'", 'terminal')
    check("update session_v2 set workspace_id='remote' where id='c'")
    check("update session_v2 set directory='/other' where id='c'")
    check("update session_v2 set parent_id=null where id='c'")
    db.exec(`insert into session_inbox values('p','synthetic','${delivery('c')}');
    insert into session_inbox values('p','synthetic','${delivery('sibling')}')`)
    expect(read()?.reason).toBe('busy')
    db.exec(`delete from session_inbox where json_extract(payload,'$.metadata.childID')='c';
    insert into session_message values('p',2,'synthetic',400,'${delivery('c')}')`)
    expect(read(400)?.reason).toBe('failure')
  } finally {
    db.close()
  }
})
