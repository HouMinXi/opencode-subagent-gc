import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  existsSync,
  chmodSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { hasPending, readPermit, reserve } from '../src/permit.ts'

const home = '/lab/home'
const config = join(home, '.config')
const permitPath = join(config, 'opencode-subagent-gc.json')
const pendingPath = join(config, 'opencode-subagent-gc.pending')
const work = '/lab/work'
const risk = 'interrupt-and-recursive-delete'
const oldXDG = process.env.XDG_CONFIG_HOME
if (process.env.HOME !== home || process.cwd() !== '/repo' || existsSync('/home'))
  throw Error('run tests/unit.py')

function valid(overrides: Record<string, unknown> = {}) {
  return { mode: 'auto', directory: work, acceptRisk: risk, ...overrides }
}

function writePermit(value: unknown, mode = 0o600) {
  rmSync(permitPath, { force: true })
  writeFileSync(permitPath, JSON.stringify(value))
  chmodSync(permitPath, mode)
}

function writeRaw(value: string | Uint8Array, mode = 0o600) {
  rmSync(permitPath, { force: true })
  writeFileSync(permitPath, value)
  chmodSync(permitPath, mode)
}

beforeEach(() => {
  delete process.env.XDG_CONFIG_HOME
  rmSync(config, { recursive: true, force: true })
  mkdirSync(home, { recursive: true, mode: 0o700 })
  chmodSync(home, 0o700)
  mkdirSync(config, { mode: 0o700 })
})

afterEach(() => {
  rmSync(config, { recursive: true, force: true })
  if (oldXDG === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = oldXDG
})

test('permit is opt-in and rejects every malformed or unsafe source', () => {
  expect(readPermit(work)).toBeUndefined()
  writePermit(valid())
  const auto = readPermit(work)
  expect(auto?.mode).toBe('auto')
  expect(typeof auto?.stamp).toBe('string')
  writePermit(valid({ mode: 'maintenance' }))
  expect(readPermit(work)?.mode).toBe('maintenance')

  for (const bad of [
    valid({ directory: '/lab/work/sub' }),
    valid({ directory: '/lab/work/' }),
    valid({ directory: 'lab/work' }),
    valid({ acceptRisk: 'yes' }),
    valid({ extra: true }),
    { mode: 'auto', directory: work },
    valid({ mode: 'preview' }),
    valid({ mode: 1 }),
    valid({ directory: 42 }),
    [],
    null,
  ]) {
    writePermit(bad)
    expect(readPermit(work)).toBeUndefined()
  }
  expect(readPermit('/lab/work/')).toBeUndefined()
  expect(readPermit('lab/work')).toBeUndefined()

  writeRaw(`{"mode":"auto","mode":"auto","directory":"${work}","acceptRisk":"${risk}"}`)
  expect(readPermit(work)).toBeUndefined()
  writeRaw(`{"mode":0,"m\\u006fde":"auto","directory":"${work}","acceptRisk":"${risk}"}`)
  expect(readPermit(work)).toBeUndefined()
  writeRaw(`{"mode":"auto","directory":"${work}","acceptRisk":"${risk}","acceptRisk":"${risk}"}`)
  expect(readPermit(work)).toBeUndefined()
  writeRaw('')
  expect(readPermit(work)).toBeUndefined()
  writeRaw('{')
  expect(readPermit(work)).toBeUndefined()
  writeRaw(new Uint8Array([0xff, 0xfe, 0xfd]))
  expect(readPermit(work)).toBeUndefined()
  writeRaw(
    Buffer.concat([
      Buffer.from(`{"mode":"auto","directory":"${work}","acceptRisk":"${risk}","x":`),
      Buffer.from([0xc3, 0x28]),
      Buffer.from('}'),
    ]),
  )
  expect(readPermit(work)).toBeUndefined()

  const base = JSON.stringify(valid())
  writeRaw(base + ' '.repeat(4096 - base.length))
  expect(readPermit(work)?.mode).toBe('auto')
  writeRaw(base + ' '.repeat(4097 - base.length))
  expect(readPermit(work)).toBeUndefined()

  writePermit(valid(), 0o644)
  expect(readPermit(work)).toBeUndefined()
  writePermit(valid(), 0o660)
  expect(readPermit(work)).toBeUndefined()
  writePermit(valid(), 0o400)
  expect(readPermit(work)).toBeUndefined()

  writePermit(valid())
  linkSync(permitPath, permitPath + '.link')
  expect(readPermit(work)).toBeUndefined()
  unlinkSync(permitPath + '.link')

  unlinkSync(permitPath)
  symlinkSync(join(config, 'target.json'), permitPath)
  writeFileSync(join(config, 'target.json'), JSON.stringify(valid()))
  chmodSync(join(config, 'target.json'), 0o600)
  expect(readPermit(work)).toBeUndefined()
  unlinkSync(permitPath)
  unlinkSync(join(config, 'target.json'))

  mkdirSync(permitPath)
  expect(readPermit(work)).toBeUndefined()
  rmSync(permitPath, { recursive: true })

  writePermit(valid())
  chmodSync(home, 0o770)
  expect(readPermit(work)).toBeUndefined()
  chmodSync(home, 0o700)
  chmodSync(config, 0o770)
  expect(readPermit(work)).toBeUndefined()
  chmodSync(config, 0o700)
  expect(readPermit(work)?.mode).toBe('auto')

  process.env.XDG_CONFIG_HOME = '/lab/other-config'
  expect(readPermit(work)).toBeUndefined()
  delete process.env.XDG_CONFIG_HOME
  expect(readPermit(work)?.mode).toBe('auto')
})

test('adaptive pace is a strict opt-in for auto permits only', () => {
  writePermit(valid())
  const legacy = readPermit(work)
  expect(legacy?.mode).toBe('auto')
  expect(Object.keys(legacy!)).toEqual(['mode', 'stamp'])
  expect('adaptive' in legacy!).toBeFalse()

  writePermit(valid({ pace: 'adaptive' }))
  const opted = readPermit(work)
  expect(opted?.mode).toBe('auto')
  expect(opted?.adaptive).toBeTrue()
  expect(Object.keys(opted!)).toEqual(['mode', 'stamp', 'adaptive'])
  expect(opted?.stamp).not.toBe(legacy!.stamp)
  expect(readPermit(work)?.stamp).toBe(opted!.stamp)

  const pretty = JSON.stringify(valid({ pace: 'adaptive' }), null, 2)
  writeRaw(pretty)
  expect(readPermit(work)?.adaptive).toBeTrue()

  for (const bad of [
    valid({ mode: 'maintenance', pace: 'adaptive' }),
    valid({ pace: 'regular' }),
    valid({ pace: 'ADAPTIVE' }),
    valid({ pace: true }),
    valid({ pace: 1 }),
    valid({ pace: null }),
    valid({ pace: ['adaptive'] }),
    valid({ pace: { value: 'adaptive' } }),
    valid({ other: 'adaptive' }),
    valid({ pace: 'adaptive', extra: 'x' }),
    { mode: 'auto', directory: work, pace: 'adaptive' },
    { mode: 'auto', acceptRisk: risk, pace: 'adaptive' },
    { mode: 'auto', directory: work, acceptRisk: risk, pace: 'adaptive', adaptive: true },
  ]) {
    writePermit(bad)
    expect(readPermit(work)).toBeUndefined()
  }

  writeRaw(`{"mode":"auto","directory":"${work}","acceptRisk":"${risk}","pace":"adaptive","pace":"adaptive"}`)
  expect(readPermit(work)).toBeUndefined()
  writeRaw(
    `{"mode":"auto","directory":"${work}","acceptRisk":"${risk}","pace":"adaptive","p\\u0061ce":"adaptive"}`,
  )
  expect(readPermit(work)).toBeUndefined()
  writeRaw(`{"mode":"auto","directory":"${work}","acceptRisk":"${risk}","p\\u0061ce":"adaptive"}`)
  expect(readPermit(work)).toBeUndefined()
  writeRaw(`{"mode":"auto","directory":"${work}","acceptRisk":"${risk}","pace":"adapt\\u0069ve"}`)
  expect(readPermit(work)).toBeUndefined()
  writeRaw(`{"mode":"auto","directory":"${work}","acceptRisk":"${risk}","pace":{"value":"adaptive"}}`)
  expect(readPermit(work)).toBeUndefined()
  writePermit({ pace: 'adaptive', ...valid() })
  expect(readPermit(work)?.adaptive).toBeTrue()
})

test('stamp changes when the permit is edited or replaced', () => {
  writePermit(valid())
  const first = readPermit(work)
  expect(first).toBeDefined()
  expect(readPermit(work)?.stamp).toBe(first!.stamp)

  writePermit(valid({ mode: 'maintenance' }))
  const edited = readPermit(work)
  expect(edited?.mode).toBe('maintenance')
  expect(edited?.stamp).not.toBe(first!.stamp)

  const content = readFileSync(permitPath)
  writeFileSync(permitPath + '.tmp', content)
  chmodSync(permitPath + '.tmp', 0o600)
  renameSync(permitPath + '.tmp', permitPath)
  const replaced = readPermit(work)
  expect(replaced?.mode).toBe('maintenance')
  expect(replaced?.stamp).not.toBe(edited!.stamp)
})

test('pending witness blocks new batches across restart and clears only its own file', async () => {
  expect(hasPending()).toBeFalse()
  const input = { childID: 'ses_child', parent: 'ses_parent', noticeSeq: 7, preparedAt: 123456 }
  const reserved = reserve(input)
  expect(hasPending()).toBeTrue()
  expect(() => reserved.verify()).not.toThrow()
  const raw = readFileSync(pendingPath, 'utf8')
  expect(JSON.parse(raw)).toEqual(input)
  expect(raw).not.toContain('body')

  const child = Bun.spawnSync(
    [process.execPath, '-e', `import { hasPending } from '/repo/src/permit.ts'; console.log(hasPending())`],
    { cwd: '/repo' },
  )
  expect(child.exitCode).toBe(0)
  expect(child.stdout.toString().trim()).toBe('true')

  expect(() => reserve({ ...input, childID: 'ses_other' })).toThrow()
  expect(JSON.parse(readFileSync(pendingPath, 'utf8')).childID).toBe('ses_child')

  reserved.clear()
  expect(hasPending()).toBeFalse()
  expect(() => reserved.verify()).toThrow()
  expect(() => reserved.clear()).toThrow()

  const next = reserve({ ...input, childID: 'ses_next' })
  next.clear()
  expect(hasPending()).toBeFalse()
})

test('reserve rejects invalid input and unsafe pending paths', () => {
  const input = { childID: 'ses_child', parent: 'ses_parent', noticeSeq: 7, preparedAt: 123456 }
  for (const bad of [
    { ...input, childID: '' },
    { ...input, parent: '' },
    { ...input, noticeSeq: -1 },
    { ...input, noticeSeq: 1.5 },
    { ...input, preparedAt: -1 },
    { ...input, preparedAt: Number.MAX_SAFE_INTEGER + 1 },
    { ...input, extra: true },
    null,
  ]) {
    expect(() => reserve(bad as typeof input)).toThrow()
    expect(hasPending()).toBeFalse()
  }

  writeFileSync(pendingPath, '')
  expect(hasPending()).toBeTrue()
  expect(() => reserve(input)).toThrow()
  unlinkSync(pendingPath)

  mkdirSync(pendingPath)
  expect(hasPending()).toBeTrue()
  expect(() => reserve(input)).toThrow()
  rmSync(pendingPath, { recursive: true })

  const target = join(config, 'target')
  writeFileSync(target, 'keep')
  symlinkSync(target, pendingPath)
  expect(hasPending()).toBeTrue()
  expect(() => reserve(input)).toThrow()
  expect(readFileSync(target, 'utf8')).toBe('keep')
  unlinkSync(pendingPath)
  unlinkSync(target)

  chmodSync(config, 0o770)
  expect(() => reserve(input)).toThrow()
  expect(hasPending()).toBeFalse()
  chmodSync(config, 0o700)
  expect(() => reserve(input)).not.toThrow()
})

test('verify and clear fail closed on unlink, edit, replacement and link changes', () => {
  const input = { childID: 'ses_child', parent: 'ses_parent', noticeSeq: 7, preparedAt: 123456 }

  const unlinked = reserve(input)
  unlinkSync(pendingPath)
  expect(hasPending()).toBeFalse()
  expect(() => unlinked.verify()).toThrow()
  expect(() => unlinked.clear()).toThrow()
  expect(hasPending()).toBeFalse()

  const edited = reserve(input)
  writeFileSync(pendingPath, '{"childID":"other"}')
  chmodSync(pendingPath, 0o600)
  expect(() => edited.verify()).toThrow()
  expect(() => edited.clear()).toThrow()
  expect(readFileSync(pendingPath, 'utf8')).toBe('{"childID":"other"}')
  unlinkSync(pendingPath)

  const replaced = reserve(input)
  const content = readFileSync(pendingPath)
  writeFileSync(pendingPath + '.tmp', content)
  chmodSync(pendingPath + '.tmp', 0o600)
  renameSync(pendingPath + '.tmp', pendingPath)
  expect(() => replaced.verify()).toThrow()
  expect(() => replaced.clear()).toThrow()
  expect(hasPending()).toBeTrue()
  unlinkSync(pendingPath)

  const modeChanged = reserve(input)
  chmodSync(pendingPath, 0o644)
  expect(() => modeChanged.verify()).toThrow()
  expect(() => modeChanged.clear()).toThrow()
  expect(hasPending()).toBeTrue()
  chmodSync(pendingPath, 0o600)
  unlinkSync(pendingPath)

  const linked = reserve(input)
  linkSync(pendingPath, pendingPath + '.link')
  expect(() => linked.verify()).toThrow()
  expect(() => linked.clear()).toThrow()
  expect(hasPending()).toBeTrue()
  unlinkSync(pendingPath + '.link')
  unlinkSync(pendingPath)

  const swapped = reserve(input)
  unlinkSync(pendingPath)
  const target = join(config, 'target')
  writeFileSync(target, 'keep')
  symlinkSync(target, pendingPath)
  expect(() => swapped.verify()).toThrow()
  expect(() => swapped.clear()).toThrow()
  expect(readFileSync(target, 'utf8')).toBe('keep')
  expect(hasPending()).toBeTrue()
})
