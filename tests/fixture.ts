import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'

export function fixture() {
  if (homedir() !== '/lab/home' || existsSync('/home') || !existsSync('/lab/work'))
    throw Error('run tests/unit.py')
  mkdirSync('/lab/home/.local/share/opencode', { recursive: true, mode: 0o700 })
  const path = '/lab/home/.local/share/opencode/opencode.db'
  if (existsSync(path)) throw Error('expected fresh sandbox')
  const db = new Database(path, { create: true })
  db.exec(`pragma journal_mode=wal;
    create table session_v2(id text primary key, directory text default '/lab/work', project_id text default 'p',
      workspace_id text, parent_id text, fork_session_id text, metadata text, revert text, time_archived integer,
      time_suspended integer, time_compacting integer, doorbell integer not null default false, resume_attempts integer not null default 0,
      time_busy integer default 100, time_idle integer default 200, time_updated integer default 201, idle_outcome text default 'failed');
    create table session_message(session_id text, seq integer, type text, time_created integer, data text, unique(session_id,seq));
    create table session_inbox(session_id text, type text, payload text);
    create table job(session_id text, child_session_id text);
    create table automation(session_id text);
    insert into session_v2(id,parent_id) values('p',null),('c','p');
    insert into session_message values('c',1,'idle',200,'{"outcome":"failed"}');`)
  db.run('insert into session_message values(?,?,?,?,?)', ['p', 1, 'synthetic', 300, delivery('c')])
  const close = db.close.bind(db)
  db.close = () => {
    close()
    unlinkSync(path)
  }
  return db
}

export function indexedFixture() {
  const db = fixture()
  db.exec(`create index by_workspace on session_v2(workspace_id);
    create index by_project on session_v2(project_id);
    create index by_parent on session_v2(parent_id, time_updated);`)
  return db
}

export function delivery(childID: string, state = 'error') {
  return JSON.stringify({
    metadata: { source: 'subagent', childID, state },
    text: `<background-result kind="subagent" sessionID="${childID}" state="${state}" description="test">\nbody`,
  })
}
