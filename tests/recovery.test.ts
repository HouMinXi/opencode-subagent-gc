import { expect, test } from 'bun:test'
import { copyFileSync, renameSync } from 'node:fs'
import { fixture } from './fixture.ts'
import { Pool, Scope } from '../src/runtime.ts'
import { batch, openReader } from '../src/reader.ts'
import { Worker } from 'node:worker_threads'

test('exclusive lock is not an empty set; retry after release reads real rows', () => {
  const host = fixture()
  try {
    host.run('pragma locking_mode=exclusive')
    host.run('begin exclusive')
    expect(openReader).toThrow(/locked/)
    host.run('rollback')
    host.run('pragma locking_mode=normal')
    host.query('select count(*) from session_v2').get()
    const { db } = openReader()
    try {
      const result = batch(db, { directory: '/lab/work', after: null })
      expect(result.items.map((i) => i.reason)).toEqual(['failure'])
    } finally {
      db.close()
    }
  } finally {
    host.close()
  }
})

for (const suffix of ['', '-wal', '-shm']) {
  test(`inode change after the first of two batches: db${suffix}`, async () => {
    const host = fixture()
    const file = host.filename + suffix
    host.transaction(() => {
      for (let i = 0; i < 100; i++) host.run("insert into session_v2(id,parent_id) values(?,'p')", ['d' + i])
    })()
    let switched = false
    const pool = new Pool(() => {
      const worker = new Worker(new URL('../src/worker.ts', import.meta.url))
      worker.once('message', (msg) => {
        if (!msg?.page?.next) return
        renameSync(file, file + '.old')
        copyFileSync(file + '.old', file)
        switched = true
      })
      return worker
    })
    const scope = new Scope('/lab/work', pool)
    try {
      const first = scope.query({})
      if (first.status !== 'scanning') throw Error('no scan')
      for (let i = 0; i < 100 && scope.scan; i++) await Bun.sleep(10)
      expect(switched).toBeTrue()
      expect(scope.query({ generation: first.generation, offset: 0 })).toEqual({
        status: 'unavailable',
        reason: 'offline',
      })
      expect(scope.estimate.size).toBe(0)
    } finally {
      await scope.dispose()
      if (switched) renameSync(file + '.old', file)
      host.close()
    }
  })
  test(`a new inode before page fetch revokes both directories: db${suffix}`, async () => {
    const host = fixture()
    const file = host.filename + suffix
    const pool = new Pool()
    const a = new Scope('/lab/work', pool),
      b = new Scope('/other', pool)
    try {
      const [one, two] = await Promise.all(
        [a, b].map(async (scope) => {
          const start = scope.query({})
          if (start.status !== 'scanning') throw Error('no generation')
          const args = { generation: start.generation, offset: 0 }
          for (let i = 0; i < 100; i++) {
            const current = scope.query(args)
            if (current.status === 'ok') {
              expect(current.total).toBe(scope === a ? 1 : 0)
              return args
            }
            await Bun.sleep(10)
          }
          throw Error('no original page')
        }),
      )
      renameSync(file, file + '.old')
      try {
        copyFileSync(file + '.old', file)
        expect(a.query(one)).toEqual({ status: 'unavailable', reason: 'offline' })
        expect(b.query(two)).toEqual({ status: 'unavailable', reason: 'offline' })
      } finally {
        renameSync(file + '.old', file)
      }
    } finally {
      await a.dispose()
      await b.dispose()
      host.close()
    }
  })
}
