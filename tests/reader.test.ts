import { expect, test } from 'bun:test'
import { fixture, delivery } from './fixture.ts'
import { batch } from '../src/reader.ts'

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
