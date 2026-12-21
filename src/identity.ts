import { lstatSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

const home = homedir()
const root = join(home, '.local/share/opencode')
export const path = join(root, 'opencode.db')
const files = [path, path + '-wal', path + '-shm']
const fd = '/proc/self/fd/'
export type Identity = { chain: string[]; descriptors: string[] }

function requireSafe(ok: boolean) {
  if (!ok) throw Error('unverified database')
}

function key(s: { dev: bigint; ino: bigint }) {
  return `${s.dev}:${s.ino}`
}

function inspect() {
  requireSafe(
    process.platform === 'linux' &&
      isAbsolute(home) &&
      resolve(home) === home &&
      home !== '/' &&
      (!process.env.XDG_DATA_HOME || process.env.XDG_DATA_HOME === join(home, '.local/share')) &&
      !process.env.OPENCODE_DB &&
      !process.env.OPENCODE_DB_PATH,
  )
  const uid = BigInt(process.getuid!())
  let current = '/',
    privateParent = false,
    inHome = false
  const chain: string[] = []
  for (const part of root.split('/')) {
    current = join(current, part)
    if (current === home) inHome = true
    const s = lstatSync(current, { bigint: true })
    requireSafe(
      s.isDirectory() &&
        (s.uid === uid || (!inHome && s.uid === 0n)) &&
        !(s.mode & 0o002n) &&
        (!(s.mode & 0o020n) || privateParent),
    )
    if (s.uid === uid && (s.mode & 0o7777n) === 0o700n) privateParent = true
    chain.push(key(s))
  }
  for (const name of files) {
    const s = lstatSync(name, { bigint: true })
    requireSafe(s.isFile() && s.nlink === 1n && s.uid === uid && (s.mode & 0o7777n) === 0o600n)
    chain.push(key(s))
  }
  return chain
}

// Inspect descriptors without opening them. Closing another handle to the
// same inode can drop the host's POSIX file locks.
export function capture(): Identity {
  const chain = inspect()
  const wanted = chain.slice(-3)
  const descriptors = ['', '', '']
  for (const name of readdirSync(fd)) {
    const s = statSync(fd + name, { bigint: true, throwIfNoEntry: false })
    if (!s?.isFile()) continue
    const i = wanted.indexOf(key(s))
    if (i >= 0 && !descriptors[i]) descriptors[i] = name
    if (descriptors.every(Boolean)) break
  }
  requireSafe(descriptors.every(Boolean))
  return { chain, descriptors }
}

export function verify(base: Identity) {
  const next = inspect()
  requireSafe(next.length === base.chain.length && next.every((k, i) => k === base.chain[i]))
  for (const [i, name] of base.descriptors.entries()) {
    requireSafe(key(statSync(fd + name, { bigint: true })) === next.at(i - 3))
  }
}
