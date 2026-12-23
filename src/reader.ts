import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import {
  decide,
  headerState,
  matchesNotice,
  validCandidate,
  type Candidate,
  type Evidence,
  type Item,
  type Notice,
} from './policy.ts'
import { capture, path, verify } from './identity.ts'
import { isKnownNonReport } from './non-report.ts'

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
    previews.set(db, undefined)
    return { db, base }
  } catch (err) {
    db.close()
    throw err
  }
}

export type Request = { directory: string; after: string | null; ids?: string[] }
export type RecordItem = Item & { parent: string; fork: string | null }
export type Page = { items: RecordItem[]; next: string | null }
export type { Candidate } from './policy.ts'
export type PageRow = { childID: string; candidate?: Candidate; ancestorBusy?: boolean; noticeHold?: true }
export type HistoryMetrics = { historyRows: number; historyBytes: number }
type Row = Omit<Evidence, 'related' | 'busy'> & {
  prior: string
  parent: string
  fork: string | null
  projectID: string
  workspace: string | null
  lastSeq: number | null
  related: number
  busy: number
}

// UNION bounds the walk even with a cycle. A valid chain reaches a root
// without leaving the child's local directory or project.
// CROSS JOIN keeps the ancestor ID on the outside of each lookup. Unary +
// excludes the low-selectivity workspace index from SQLite's page plan;
// IS NULL still rejects every non-null workspace, regardless of affinity.
const rows = `select c.id childID, c.parent_id parent, c.fork_session_id fork,
  c.project_id projectID, c.workspace_id workspace,
  c.time_busy busyAt, c.time_idle idleAt, c.idle_outcome outcome, c.time_updated updated,
  m.type lastType, m.seq lastSeq, m.time_created lastAt,
  (select json_group_array(prev.time_created order by prev.seq) from session_message prev
    where prev.session_id=c.id and prev.type='idle' and prev.seq<m.seq
      and case when json_valid(prev.data) then coalesce(json_extract(prev.data,'$.outcome')=c.idle_outcome,1) else 1 end) prior,
  case when m.type='idle' and json_valid(m.data) then json_extract(m.data,'$.outcome') end lastOutcome,
  (c.parent_id<>'' and c.id<>'' and c.fork_session_id is null and c.metadata is null and c.revert is null
    and c.time_archived is null and not exists(select 1 from automation where session_id=c.id)
    and not exists(select 1 from session_v2 where parent_id=c.id)
    and c.id not in (select fork_session_id from session_v2 where fork_session_id is not null)
    and exists(with recursive ancestor(id) as (
      select c.parent_id union select s.parent_id from ancestor a cross join session_v2 s on s.id=a.id
      where s.id<>'' and s.directory=c.directory and s.project_id=c.project_id and s.workspace_id is null
    ) select 1 from ancestor where id is null)) related,
  (c.time_suspended is not null or c.time_compacting is not null or c.doorbell is not 0 or c.resume_attempts is not 0
    or exists(select 1 from session_inbox where session_id=c.id)
    or exists(select 1 from job where session_id=c.id or child_session_id=c.id)) busy
  from session_v2 c left join session_message m on m.session_id=c.id and m.seq=(
    select max(seq) from session_message where session_id=c.id)
  where c.directory=? and +c.workspace_id is null and c.parent_id is not null and `

// SQLite text functions can stop at NUL. Check the bytes before projecting a
// header. Reject duplicate keys rather than mixing SQLite and JS key selection.
function projection(column: 'payload' | 'data') {
  const text = `json_extract(${column},'$.text')`
  return `case
    when typeof(${column}) <> 'text' or length(cast(${column} as blob)) > 1048576
      or instr(cast(${column} as blob),x'00') or not json_valid(${column}) then null
    when exists (select 1 from json_tree(${column}) where typeof(key)='text'
      group by parent, key having count(*)>1) then null
    when json_type(${column},'$.metadata.source') is null then ${column === 'data' ? column : 'null'}
    when json_type(${column},'$.metadata.source')='text' then
      json_object('metadata',json_extract(${column},'$.metadata'),
        'text',substr(${text},1,min(2049,coalesce(nullif(instr(${text},char(10)),0)-1,2049)))) end as evidence`
}

type Message = { evidence: string | null; at: number; seq: number }
type NoticeWithSeq = Notice & { seq: number }

// An unrecognized message is a barrier, never a reason to accept older evidence.
function classify(row: Message, parent: string, directory: string, now: number) {
  if (!row.evidence) return
  let data
  try {
    data = JSON.parse(row.evidence)
  } catch {
    return
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return
  const meta = data.metadata
  const source = meta?.source
  if (source === undefined) {
    if (isKnownNonReport(data, row.at, directory, parent, now)) return 'skip'
    return
  }
  if (typeof source !== 'string' || !source || source.trim() !== source) return
  const line = typeof data.text === 'string' ? data.text.split('\n', 1)[0] : ''
  if (source !== 'subagent') {
    if ('childID' in meta || 'notice' in meta || 'instruction' in meta) return
    if (/^\s*<background-result\b.*\bkind="subagent"/.test(line)) return
    return 'skip'
  }
  const id = meta.childID
  if ('notice' in meta || 'instruction' in meta) return
  const notice: Notice = { at: row.at, state: meta.state, line }
  if (typeof id !== 'string' || !id || line.length > 2048) return
  // Outstanding work changes the header, not the job's stored outcome. Its
  // owner is known, but this message cannot satisfy a terminal receipt.
  const state = headerState(id, line)
  if (!state || (state !== notice.state && !(state === 'running' && notice.state === 'completed'))) return
  return { id, notice }
}

type Report = { id: string; notice: NoticeWithSeq }
type Prefix = { consumed: number; reports: Report[] }
type Preview = {
  version: number
  directory: string
  after: string | null
  now: number
  remaining: number
  parents: Map<string, Prefix>
}

// Only dedicated read-only connections qualify. data_version is meaningful
// only on the same connection, inside the transaction that will read the page.
const previews = new WeakMap<Database, Preview | undefined>()

function previewFor(db: Database, req: Request, now: number): Preview | undefined {
  if (!previews.has(db)) return
  const prev = previews.get(db)
  previews.set(db, undefined)
  if (req.ids || !Number.isSafeInteger(now)) return
  const version = db.query('select data_version from pragma_data_version').values()[0]?.[0]
  if (typeof version !== 'number' || !Number.isSafeInteger(version)) return
  if (
    prev &&
    req.after !== null &&
    req.after === prev.after &&
    req.directory === prev.directory &&
    version === prev.version &&
    now >= prev.now
  ) {
    prev.now = now
    return prev
  }
  return { version, directory: req.directory, after: null, now, remaining: 4096, parents: new Map() }
}

// Retain only a bounded prefix of validated headers, never message bodies,
// barriers, inbox results, decisions or permissions. Resume at the first row
// not yet classified, including an unrecognized row that may be time-sensitive.
function* history(
  db: Database,
  parent: string,
  directory: string,
  now: number,
  preview?: Preview,
  metrics?: HistoryMetrics,
) {
  let prefix = preview?.parents.get(parent)
  if (!prefix && preview && preview.parents.size < 64) {
    prefix = { consumed: 0, reports: [] }
    preview.parents.set(parent, prefix)
  }
  if (prefix) yield* prefix.reports
  const delivered = db.query<Message, [string, number]>(
    `select time_created as at, seq, ${projection('data')} from session_message
     where session_id=? and type='synthetic' order by seq desc limit -1 offset ?`,
  )
  for (const n of delivered.iterate(parent, prefix?.consumed ?? 0)) {
    if (metrics) {
      metrics.historyRows++
      metrics.historyBytes += Buffer.byteLength(n.evidence ?? '')
    }
    const result = classify(n, parent, directory, now)
    if (!result) break
    const report = result === 'skip' ? undefined : { id: result.id, notice: { ...result.notice, seq: n.seq } }
    if (preview && prefix && preview.remaining > 0) {
      preview.remaining--
      prefix.consumed++
      if (report) prefix.reports.push(report)
    }
    if (report) yield report
  }
}

function messages(
  db: Database,
  parent: string,
  prior: Map<string, number[]>,
  now: number,
  directory: string,
  preview?: Preview,
  metrics?: HistoryMetrics,
) {
  const pending = new Set<string>()
  const latest = new Map<string, NoticeWithSeq>()
  const needed = new Set(prior.keys())
  for (const row of db
    .query<Message, [string]>(
      `select 0 as at, 0 as seq, ${projection('payload')} from session_inbox where session_id=? and type='synthetic'`,
    )
    .iterate(parent)) {
    const result = classify(row, parent, directory, now)
    if (!result) return { pending: needed, latest }
    if (result === 'skip') continue
    const { id } = result
    pending.add(id)
  }
  for (const { id, notice } of history(db, parent, directory, now, preview, metrics)) {
    if (!needed.has(id)) continue
    const first = latest.get(id)
    const earlier = prior.get(id)!
    if (!first) latest.set(id, notice)
    else if (first.state === notice.state && matchesNotice(id, notice)) {
      const idle = earlier.at(-1)
      if (
        idle != null &&
        Number.isSafeInteger(idle) &&
        idle >= 0 &&
        Number.isSafeInteger(notice.at) &&
        notice.at > idle &&
        notice.at <= now
      )
        earlier.pop()
    }
    if (!earlier.length) needed.delete(id)
    if (!needed.size) break
  }
  // One delayed report cannot cover two matching outcomes. Sufficient reports
  // are necessary, not proof: V2 does not persist a child turn ID on a report.
  for (const id of needed) latest.delete(id)
  return { pending, latest }
}

type Evaluated = {
  row: Row
  item: Item | undefined
  notice: NoticeWithSeq | undefined
  ancestorBusy?: boolean
}

function evaluate(
  db: Database,
  req: Request,
  now: number,
  {
    earlyAncestors,
    preview,
    metrics,
  }: { earlyAncestors?: boolean; preview?: Preview; metrics?: HistoryMetrics },
): { items: Evaluated[]; next: string | null } {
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
  const blocked = new Set<string>()
  if (earlyAncestors) {
    for (const parent of families.keys()) if (ancestorBusy(db, parent)) blocked.add(parent)
  }
  const notices = new Map(
    [...families]
      .filter(([parent]) => !blocked.has(parent))
      .map(([parent, prior]) => [parent, messages(db, parent, prior, now, req.directory, preview, metrics)]),
  )
  const items = list.map((r) => {
    if (r.related && blocked.has(r.parent))
      return {
        row: r,
        item: undefined,
        notice: undefined,
        ancestorBusy: true,
      }
    const family = notices.get(r.parent)
    const evidence = { ...r, related: !!r.related, busy: !!r.busy || !!family?.pending.has(r.childID) }
    const notice = family?.latest.get(r.childID)
    return { row: r, item: decide(evidence, notice, now), notice }
  })
  return { items, next: !req.ids && list.length === 100 ? list[99].childID : null }
}

export function batch(db: Database, req: Request, now = Date.now()): Page {
  return db.transaction(() => {
    validate(db)
    const preview = previewFor(db, req, now)
    const { items, next } = evaluate(db, req, now, { preview })
    if (preview && next !== null) {
      preview.after = next
      previews.set(db, preview)
    }
    return {
      items: items.map(({ row, item }) => {
        if (!item) throw Error('missing preview decision')
        return { ...item, parent: row.parent, fork: row.fork }
      }),
      next,
    }
  })()
}

// The stamp covers identities and timing only. Message bodies stay out of it.
function stampOf(directory: string, row: Row, notice: NoticeWithSeq) {
  const bound = JSON.stringify([
    row.childID,
    row.parent,
    row.projectID,
    directory,
    row.workspace,
    row.busyAt,
    row.idleAt,
    row.updated,
    row.lastSeq,
    row.lastType,
    row.lastAt,
    row.outcome,
    row.lastOutcome,
    notice.seq,
    notice.at,
    notice.state,
  ])
  return createHash('sha256').update(bound).digest('hex')
}

export function candidates(
  db: Database,
  directory: string,
  after: string | null,
  now = Date.now(),
  metrics?: HistoryMetrics,
): PageRow[] {
  return db.transaction(() => {
    validate(db)
    const { items } = evaluate(db, { directory, after }, now, { earlyAncestors: true, metrics })
    return items.map<PageRow>(({ row, item, notice, ancestorBusy }) => {
      if (ancestorBusy) return { childID: row.childID, ancestorBusy: true }
      if (item?.reason === 'notice') return { childID: row.childID, noticeHold: true }
      if (item?.decision !== 'candidate' || !notice) return { childID: row.childID }
      return {
        childID: row.childID,
        candidate: {
          childID: row.childID,
          parent: row.parent,
          projectID: row.projectID,
          noticeSeq: notice.seq,
          noticeAt: notice.at,
          noticeState: notice.state,
          stamp: stampOf(directory, row, notice),
        },
      }
    })
  })()
}

function globalQuiet(db: Database) {
  const row = db
    .query(
      `select 1 from session_v2
        where time_suspended is not null or time_compacting is not null
          or doorbell<>0 or resume_attempts<>0
      union all select 1 from session_inbox
      union all select 1 from job
      union all select 1 from automation
      limit 1`,
    )
    .get()
  return !row
}

// Every ancestor is checked for execution occupancy, retry, compaction,
// inbox and job records. Missing or cyclic ancestry is unknown state.
function ancestorBusy(db: Database, parent: string) {
  const seen = new Set<string>()
  let id: string | null = parent
  while (id !== null) {
    if (seen.has(id) || seen.size >= 1000) throw Error('unverified ancestry')
    seen.add(id)
    const row = db
      .query<
        {
          parent_id: string | null
          suspended: number | null
          compacting: number | null
          doorbell: number
          resume: number
          inbox: number
          job: number
        },
        [string]
      >(
        `select s.parent_id, s.time_suspended suspended, s.time_compacting compacting,
          s.doorbell, s.resume_attempts resume,
          exists(select 1 from session_inbox i where i.session_id=s.id) inbox,
          exists(select 1 from job j where j.session_id=s.id or j.child_session_id=s.id) job
          from session_v2 s where s.id=?`,
      )
      .get(id)
    if (!row) throw Error('unverified ancestry')
    if (
      row.suspended !== null ||
      row.compacting !== null ||
      row.doorbell !== 0 ||
      row.resume !== 0 ||
      row.inbox ||
      row.job
    )
      return true
    id = row.parent_id
  }
  return false
}

export function recheck(
  db: Database,
  directory: string,
  c: Candidate,
  maintenance: boolean,
  now = Date.now(),
  metrics?: HistoryMetrics,
): 'ok' | 'skip' | 'occupied' {
  return db.transaction(() => {
    validate(db)
    if (maintenance && !globalQuiet(db)) return 'occupied'
    if (!validCandidate(c)) return 'skip'
    const { items } = evaluate(db, { directory, after: null, ids: [c.childID] }, now, { metrics })
    const found = items.find((e) => e.row.childID === c.childID)
    if (!found || found.item?.decision !== 'candidate' || !found.notice) return 'skip'
    if (found.row.parent !== c.parent || found.row.projectID !== c.projectID) return 'skip'
    if (
      found.notice.seq !== c.noticeSeq ||
      found.notice.at !== c.noticeAt ||
      found.notice.state !== c.noticeState
    )
      return 'skip'
    if (stampOf(directory, found.row, found.notice) !== c.stamp) return 'skip'
    if (ancestorBusy(db, found.row.parent)) return 'skip'
    return 'ok'
  })()
}

export function quiet(db: Database): boolean {
  return db.transaction(() => {
    validate(db)
    return globalQuiet(db)
  })()
}

export function confirmed(db: Database, directory: string, c: Candidate): boolean {
  try {
    return db.transaction(() => {
      validate(db)
      if (!validCandidate(c)) return false
      if (db.query('select 1 from session_v2 where id=?').get(c.childID)) return false
      const parent = db
        .query<{ directory: string; project_id: string; workspace_id: string | null }, [string]>(
          'select directory, project_id, workspace_id from session_v2 where id=?',
        )
        .get(c.parent)
      if (
        !parent ||
        parent.directory !== directory ||
        parent.project_id !== c.projectID ||
        parent.workspace_id !== null
      )
        return false
      const receipt = db
        .query<Message, [string, number]>(
          `select time_created as at, seq, ${projection('data')} from session_message
            where session_id=? and seq=? and type='synthetic'`,
        )
        .get(c.parent, c.noticeSeq)
      if (!receipt || receipt.at !== c.noticeAt) return false
      const result = classify(receipt, c.parent, directory, Date.now())
      return (
        !!result &&
        result !== 'skip' &&
        result.id === c.childID &&
        result.notice.state === c.noticeState &&
        matchesNotice(c.childID, result.notice)
      )
    })()
  } catch {
    return false
  }
}
