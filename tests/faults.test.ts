import { test, expect } from 'bun:test'
import { fixture } from './fixture.ts'
import { openReader, batch } from '../src/reader.ts'
import { capture, verify } from '../src/identity.ts'
import { chmodSync, linkSync, symlinkSync, unlinkSync, renameSync, copyFileSync } from 'node:fs'

test('type, missing column and table fail closed after a good read', () => {
  const db = fixture()
  const r = openReader()
  const read = () => batch(r.db, { directory: '/lab/work', after: null })
  try {
    expect(read().items.map((x) => x.reason)).toEqual(['failure'])
    for (const name of ['doorbell', 'resume_attempts']) {
      expect(() => db.run(`update session_v2 set ${name}=null`)).toThrow('NOT NULL')
    }
    db.exec('alter table job rename column session_id to other')
    expect(read).toThrow('unexpected schema')
    db.exec('alter table job add column session_id integer')
    expect(read).toThrow('unexpected schema')
    db.exec('drop table job')
    expect(read).toThrow('expected table')
  } finally {
    r.db.close()
    db.close()
  }
})

test('a nullable occupancy flag indicates schema drift, not an idle child', () => {
  const db = fixture()
  try {
    db.exec(
      'alter table session_v2 rename column doorbell to old_flag; alter table session_v2 add column doorbell integer',
    )
    expect(openReader).toThrow('unexpected occupancy schema')
  } finally {
    db.close()
  }
})

test('missing, changed identity, links, permissions, original witnesses', () => {
  const db = fixture()
  try {
    const base = capture()
    const dir = '/lab/home/.local/share/opencode'
    chmodSync(dir, 0o777)
    expect(() => verify(base)).toThrow()
    chmodSync(dir, 0o700)
    for (const file of [db.filename, db.filename + '-wal', db.filename + '-shm']) {
      verify(base)
      chmodSync(file, 0o660)
      expect(() => verify(base)).toThrow()
      chmodSync(file, 0o600)
      linkSync(file, file + '.extra')
      expect(() => verify(base)).toThrow()
      unlinkSync(file + '.extra')
      renameSync(file, file + '.old')
      try {
        expect(openReader).toThrow()
        symlinkSync(file + '.old', file)
        expect(capture).toThrow()
        unlinkSync(file)
        copyFileSync(file + '.old', file)
        expect(() => verify(base)).toThrow()
        expect(capture).toThrow()
      } finally {
        renameSync(file + '.old', file)
      }
    }
    renameSync(dir, dir + '.old')
    symlinkSync(dir + '.old', dir)
    expect(capture).toThrow()
    unlinkSync(dir)
    renameSync(dir + '.old', dir)
    verify(base)
    expect(() => verify({ ...base, descriptors: ['0', '1', '2'] })).toThrow()
    process.env.XDG_DATA_HOME = '/other'
    try {
      expect(openReader).toThrow()
    } finally {
      delete process.env.XDG_DATA_HOME
    }
  } finally {
    db.close()
  }
})
