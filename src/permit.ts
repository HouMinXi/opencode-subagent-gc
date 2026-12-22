import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

const PERMIT = 'opencode-subagent-gc.json'
const PENDING = 'opencode-subagent-gc.pending'
const RISK = 'interrupt-and-recursive-delete'
const MAX_PERMIT = 4096

export type Permit = { mode: 'auto' | 'maintenance'; stamp: string; adaptive?: true }
export type Reservation = { verify(): void; clear(): void }
export type ReserveInput = { childID: string; parent: string; noticeSeq: number; preparedAt: number }

type Identity = { dev: bigint; ino: bigint; mtimeNs: bigint; ctimeNs: bigint; size: bigint }

function fail(message: string): never {
  throw Error(message)
}

function currentUid(): bigint {
  if (typeof process.getuid !== 'function') fail('unsupported platform')
  return BigInt(process.getuid())
}

function configDirectory(): string {
  const home = homedir()
  if (typeof home !== 'string' || !isAbsolute(home) || resolve(home) !== home || home === '/')
    fail('non-canonical home')
  const config = join(home, '.config')
  if (process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME !== config) fail('non-canonical config')
  const uid = currentUid()
  const homeStat = lstatSync(home, { bigint: true })
  if (
    !homeStat.isDirectory() ||
    homeStat.uid !== uid ||
    (homeStat.mode & 0o022n) !== 0n ||
    realpathSync(home) !== home
  )
    fail('unsafe home')
  const configStat = lstatSync(config, { bigint: true })
  if (
    !configStat.isDirectory() ||
    configStat.uid !== uid ||
    (configStat.mode & 0o022n) !== 0n ||
    realpathSync(config) !== config
  )
    fail('unsafe config')
  return config
}

function syncDirectory(directory: string) {
  let fd: number | undefined
  try {
    fd = openSync(directory, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0))
    fsyncSync(fd)
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function checkOwned(path: string, expected: Buffer, identity: Identity) {
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd, { bigint: true })
    if (!stat.isFile() || stat.uid !== currentUid() || stat.nlink !== 1n || (stat.mode & 0o7777n) !== 0o600n)
      fail('pending file changed')
    if (
      stat.dev !== identity.dev ||
      stat.ino !== identity.ino ||
      stat.size !== identity.size ||
      stat.mtimeNs !== identity.mtimeNs ||
      stat.ctimeNs !== identity.ctimeNs
    )
      fail('pending file replaced')
    const bytes = readFileSync(fd)
    if (bytes.length !== expected.length || !bytes.equals(expected)) fail('pending content changed')
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function readPermit(directory: string): Permit | undefined {
  try {
    if (
      typeof directory !== 'string' ||
      !isAbsolute(directory) ||
      resolve(directory) !== directory ||
      directory === '/'
    )
      return undefined
    if (realpathSync(directory) !== directory || !statSync(directory).isDirectory()) return undefined
    const config = configDirectory()
    const file = join(config, PERMIT)
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd, { bigint: true })
      if (
        !stat.isFile() ||
        stat.uid !== currentUid() ||
        stat.nlink !== 1n ||
        (stat.mode & 0o7777n) !== 0o600n ||
        stat.size > BigInt(MAX_PERMIT)
      )
        return undefined
      const bytes = readFileSync(fd)
      const current = lstatSync(file, { bigint: true })
      if (
        bytes.length > MAX_PERMIT ||
        current.dev !== stat.dev ||
        current.ino !== stat.ino ||
        current.ctimeNs !== stat.ctimeNs ||
        current.mtimeNs !== stat.mtimeNs
      )
        return undefined
      if (realpathSync(file) !== file) return undefined
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      const value = JSON.parse(text)
      if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
      // All values must be strings. Count the keys before JSON.parse's
      // last-key-wins behavior can hide duplicates, including escaped names.
      const tokens = text.match(/"(?:[^"\\]|\\.)*"/g)
      const keys = Object.keys(value)
      const baseKeys = ['mode', 'directory', 'acceptRisk']
      if (!baseKeys.every((key) => keys.includes(key)) || tokens?.length !== keys.length * 2) return undefined
      const adaptive = keys.includes('pace')
      if (keys.length !== (adaptive ? 4 : 3)) return undefined
      if (value.mode !== 'auto' && value.mode !== 'maintenance') return undefined
      if (value.directory !== directory || value.acceptRisk !== RISK) return undefined
      if (adaptive) {
        const index = keys.indexOf('pace') * 2
        if (
          value.mode !== 'auto' ||
          value.pace !== 'adaptive' ||
          tokens[index] !== '"pace"' ||
          tokens[index + 1] !== '"adaptive"'
        )
          return undefined
      }
      const stamp = createHash('sha256')
        .update(bytes)
        .update('\0')
        .update(`${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`)
        .digest('hex')
      return adaptive ? { mode: value.mode, stamp, adaptive: true } : { mode: value.mode, stamp }
    } finally {
      closeSync(fd)
    }
  } catch {
    return undefined
  }
}

export function hasPending(): boolean {
  try {
    const home = homedir()
    if (typeof home !== 'string' || !isAbsolute(home) || resolve(home) !== home || home === '/') return true
    lstatSync(join(home, '.config', PENDING))
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== 'ENOENT'
  }
}

export function reserve(input: ReserveInput): Reservation {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) fail('invalid reservation')
  const keys = Object.keys(input)
  if (
    keys.length !== 4 ||
    !keys.includes('childID') ||
    !keys.includes('parent') ||
    !keys.includes('noticeSeq') ||
    !keys.includes('preparedAt')
  )
    fail('invalid reservation')
  const { childID, parent, noticeSeq, preparedAt } = input
  if (typeof childID !== 'string' || !childID || typeof parent !== 'string' || !parent)
    fail('invalid reservation')
  if (
    !Number.isSafeInteger(noticeSeq) ||
    noticeSeq < 0 ||
    !Number.isSafeInteger(preparedAt) ||
    preparedAt < 0
  )
    fail('invalid reservation')
  const config = configDirectory()
  const path = join(config, PENDING)
  const content = Buffer.from(JSON.stringify({ childID, parent, noticeSeq, preparedAt }))
  let fd: number | undefined
  try {
    fd = openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    )
    writeFileSync(fd, content)
    fsyncSync(fd)
    const stat = fstatSync(fd, { bigint: true })
    if (!stat.isFile() || stat.uid !== currentUid() || stat.nlink !== 1n || (stat.mode & 0o7777n) !== 0o600n)
      fail('unsafe pending file')
    const identity: Identity = {
      dev: stat.dev,
      ino: stat.ino,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
      size: stat.size,
    }
    closeSync(fd)
    fd = undefined
    syncDirectory(config)
    return {
      verify() {
        checkOwned(path, content, identity)
      },
      clear() {
        checkOwned(path, content, identity)
        const stat = lstatSync(path, { bigint: true })
        if (!stat.isFile() || stat.dev !== identity.dev || stat.ino !== identity.ino)
          fail('pending file replaced')
        unlinkSync(path)
        syncDirectory(config)
      },
    }
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        /* preserve the original failure */
      }
    }
    throw error
  }
}
