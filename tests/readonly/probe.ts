import { Database as Native } from 'bun:sqlite'
import { appendFileSync } from 'node:fs'
import { isMainThread } from 'node:worker_threads'
import assert from 'node:assert/strict'

const record = (kind: string) => appendFileSync(import.meta.dir + '/probe.log', kind + '\n')
function statement(sql: string) {
  const s = sql.trim().toLowerCase()
  record('sql:' + JSON.stringify(sql))
  if (
    s.includes(';') ||
    !(
      s.startsWith('select ') ||
      ['pragma query_only=on', 'pragma query_only', 'pragma journal_mode'].includes(s)
    )
  )
    record('write')
  else if (s.startsWith('select c.id childid')) record('batch')
  else if (s.includes('from session_message') && s.includes("type='synthetic'")) record('notices')
  else record('read')
}
export class Database extends Native {
  constructor(path: string, options: object) {
    assert.equal(isMainThread, false)
    assert.equal(path, '/lab/home/.local/share/opencode/opencode.db')
    assert.deepEqual(options, { readonly: true, create: false })
    record('open')
    super(path, options)
    return new Proxy(this, {
      get(target, key) {
        const member = Reflect.get(target, key, target)
        if (typeof member !== 'function') return member
        return (...args: unknown[]) => {
          if (key === 'close') record('close')
          if (['run', 'exec', 'query', 'prepare'].includes(String(key))) statement(String(args[0]))
          return Reflect.apply(member, target, args)
        }
      },
    })
  }
}
