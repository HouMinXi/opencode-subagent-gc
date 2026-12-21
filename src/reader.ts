import { Database } from 'bun:sqlite'
import { decide, matchesNotice, type Evidence, type Item, type Notice } from './policy.ts'
import { capture, path, verify } from './identity.ts'

const tables: Record<string, [string, string]> = {
  session_v2: [
    'id directory parent_id project_id workspace_id fork_session_id metadata revert idle_outcome',
    'doorbell resume_attempts time_idle time_busy time_updated time_archived time_compacting time_suspended',
  ],
  session_message: ['session_id type data', 'seq time_created'],
  session_inbox: ['session_id type payload', ''],
  job: ['session_id child_session_id', ''],
  automation: ['session_id', ''],
}

function validate(db: Database) {
  if (
    db.query('pragma query_only').values()[0]?.[0] !== 1 ||
    db.query('pragma journal_mode').values()[0]?.[0] !== 'wal'
  )
    throw Error('unexpected connection')
  for (const [table, groups] of Object.entries(tables)) {
    if (
      !db.query("select 1 from pragma_table_list where schema='main' and name=? and type='table'").get(table)
    )
      throw Error('expected table')
    if (
      table === 'session_v2' &&
      db
        .query(
          `select count(*) from pragma_table_info('session_v2')
      where name in ('doorbell','resume_attempts') and "notnull"=1`,
        )
        .values()[0]?.[0] !== 2
    )
      throw Error('unexpected occupancy schema')
    const cols = new Map(
      db
        .query<{ name: string; type: string }, [string]>('select name,type from pragma_table_info(?)')
        .all(table)
        .map((c) => [c.name, c.type]),
    )
    for (const [i, group] of groups.entries())
      for (const name of group.split(' ').filter(Boolean)) {
        if (cols.get(name) !== ['TEXT', 'INTEGER'][i]) throw Error('unexpected schema')
      }
  }
}

export function openReader() {
  const base = capture()
  verify(base)
  const db = new Database(path, { readonly: true, create: false })
  try {
    verify(base)
    db.run('PRAGMA query_only=ON')
    validate(db)
    return { db, base }
  } catch (err) {
    db.close()
    throw err
  }
}

export type Request = { directory: string; after: string | null; ids?: string[] }
export type RecordItem = Item & { parent: string; fork: string | null }
export type Page = { items: RecordItem[]; next: string | null }
type Row = Omit<Evidence, 'related' | 'busy'> & {
  prior: string
  parent: string
  fork: string | null
  related: number
  busy: number
}

// UNION bounds the walk even with a cycle. A valid chain reaches a root
// without leaving the child's local directory or project.
const rows = `select c.id childID, c.parent_id parent, c.fork_session_id fork,
  c.time_busy busyAt, c.time_idle idleAt, c.idle_outcome outcome, c.time_updated updated,
  m.type lastType, m.time_created lastAt,
  (select json_group_array(prev.time_created order by prev.seq) from session_message prev
    where prev.session_id=c.id and prev.type='idle' and prev.seq<m.seq
      and case when json_valid(prev.data) then coalesce(json_extract(prev.data,'$.outcome')=c.idle_outcome,1) else 1 end) prior,
  case when m.type='idle' and json_valid(m.data) then json_extract(m.data,'$.outcome') end lastOutcome,
  (c.parent_id<>'' and c.id<>'' and c.fork_session_id is null and c.metadata is null and c.revert is null
    and c.time_archived is null and not exists(select 1 from automation where session_id=c.id)
    and not exists(select 1 from session_v2 where parent_id=c.id)
    and c.id not in (select fork_session_id from session_v2 where fork_session_id is not null)
    and exists(with recursive ancestor(id) as (
      select c.parent_id union select s.parent_id from session_v2 s join ancestor a on s.id=a.id
      where s.id<>'' and s.directory=c.directory and s.project_id=c.project_id and s.workspace_id is null
    ) select 1 from ancestor where id is null)) related,
  (c.time_suspended is not null or c.time_compacting is not null or c.doorbell is not 0 or c.resume_attempts is not 0
    or exists(select 1 from session_inbox where session_id=c.id)
    or exists(select 1 from job where session_id=c.id or child_session_id=c.id)) busy
  from session_v2 c left join session_message m on m.session_id=c.id and m.seq=(
    select max(seq) from session_message where session_id=c.id)
  where c.directory=? and c.workspace_id is null and c.parent_id is not null and `

function messages(db: Database, parent: string, prior: Map<string, number[]>, now: number) {
  const pending = new Set<string>()
  const latest = new Map<string, Notice>()
  const needed = new Set(prior.keys())
  for (const { payload } of db
    .query<{ payload: string }, [string]>(
      "select payload from session_inbox where session_id=? and type='synthetic'",
    )
    .iterate(parent)) {
    try {
      const data = JSON.parse(payload)
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('invalid payload')
      const source = data.metadata?.source
      if (typeof source !== 'string' || !source.trim()) throw Error('missing notification source')
      if (source !== 'subagent') continue
      const id = data.metadata.childID
      if (typeof id !== 'string' || !id) throw Error('missing child')
      pending.add(id)
    } catch {
      return { pending: needed, latest }
    }
  }
  const delivered = db.query<
    Notice & { id: string | null; source: string | null },
    [string]
  >(`select time_created as at,
    case when json_valid(data) then json_extract(data,'$.metadata.source') end source,
    case when json_valid(data) then json_extract(data,'$.metadata.childID') end id,
    case when json_valid(data) then json_extract(data,'$.metadata.state') end state,
    case when json_valid(data) then substr(json_extract(data,'$.text'),1,2049) end line from session_message
    where session_id=? and type='synthetic' order by seq desc`)
  for (const n of delivered.iterate(parent)) {
    // An unassignable newer message prevents fallback to older evidence.
    if (typeof n.source !== 'string' || !n.source.trim()) break
    if (n.source !== 'subagent') continue
    if (typeof n.id !== 'string' || !n.id) break
    if (!needed.has(n.id)) continue
    const line = typeof n.line === 'string' ? n.line.split('\n', 1)[0] : ''
    const notice = { at: n.at, state: n.state, line: line.length <= 2048 ? line : '' }
    const first = latest.get(n.id)
    const earlier = prior.get(n.id)!
    if (!first) latest.set(n.id, notice)
    else if (first.state === notice.state && matchesNotice(n.id, notice)) {
      const idle = earlier.at(-1)
      if (
        idle != null &&
        Number.isSafeInteger(idle) &&
        idle >= 0 &&
        Number.isSafeInteger(n.at) &&
        n.at > idle &&
        n.at <= now
      )
        earlier.pop()
    }
    if (!earlier.length) needed.delete(n.id)
    if (!needed.size) break
  }
  // One delayed report cannot cover two matching outcomes. Sufficient reports
  // are necessary, not proof: V2 does not persist a child turn ID on a report.
  for (const id of needed) latest.delete(id)
  return { pending, latest }
}

export function batch(db: Database, req: Request, now = Date.now()): Page {
  return db.transaction(() => {
    validate(db)
    const where = req.ids
      ? 'c.id in (select value from json_each(?))'
      : req.after === null
        ? "c.id>= ''"
        : 'c.id>?'
    const args = req.ids ? [JSON.stringify(req.ids)] : req.after === null ? [] : [req.after]
    const list = db
      .query<Row, (string | null)[]>(rows + where + ' order by c.id limit 100')
      .all(req.directory, ...args)
    const families = new Map<string, Map<string, number[]>>()
    for (const r of list)
      if (r.related) {
        if (!families.has(r.parent)) families.set(r.parent, new Map())
        families.get(r.parent)!.set(r.childID, JSON.parse(r.prior))
      }
    const notices = new Map(
      [...families].map(([parent, prior]) => [parent, messages(db, parent, prior, now)]),
    )
    const items = list.map((r) => {
      const family = notices.get(r.parent)
      const evidence = { ...r, related: !!r.related, busy: !!r.busy || !!family?.pending.has(r.childID) }
      return { ...decide(evidence, family?.latest.get(r.childID), now), parent: r.parent, fork: r.fork }
    })
    return { items, next: !req.ids && list.length === 100 ? list[99].childID : null }
  })()
}
