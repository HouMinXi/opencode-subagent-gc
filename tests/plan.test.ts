import { expect, test } from 'bun:test'
import { indexedFixture } from './fixture.ts'
import { candidates, recheck } from '../src/reader.ts'

test('page and final check use ordered id lookups with host indexes', () => {
  const db = indexedFixture()
  const queries: string[] = []
  const reader = new Proxy(db, {
    get(target, prop) {
      if (prop === 'query')
        return (sql: string) => {
          const statement = target.query(sql)
          if (statement.columnNames.includes('related')) queries.push(sql)
          return statement
        }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  try {
    db.exec('pragma query_only=on')
    const first = candidates(reader, '/lab/work', null, 350)
    const candidate = first[0]?.candidate
    if (!candidate) throw Error('missing control candidate')
    expect(candidates(reader, '/lab/work', 'a', 350)).toEqual(first)
    expect(recheck(reader, '/lab/work', candidate, false, 350)).toBe('ok')
    expect(queries).toHaveLength(3)
    // Check only the access paths in the pinned Bun runtime, not index names or costs.
    for (const [index, sql] of queries.entries()) {
      const plan = db.query<{ parent: number; detail: string }, []>('explain query plan ' + sql).all()
      const lookup = (alias: string) =>
        plan.find((r) => r.detail.startsWith(`SEARCH ${alias} USING `))?.detail
      expect(lookup('c')).toMatch(index === 2 ? /\(id=\?\)/ : /\(id>=?\?\)/)
      expect(lookup('s')).toMatch(/\(id=\?\)/)
      expect(plan.filter((r) => r.parent === 0 && r.detail.includes('USE TEMP B-TREE'))).toEqual([])
    }
  } finally {
    db.close()
  }
})
