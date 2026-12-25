import { isAbsolute, join, dirname } from 'node:path'
import { realpathSync, statSync, readFileSync, lstatSync, type Stats as FsStat } from 'node:fs'
import { homedir } from 'node:os'
import { Scope, Pool, events, type Change } from './runtime.ts'
import { maintenanceInput, rpc, type Query, type Result } from './rpc.ts'
import { executor, type Sessions, type Stats } from './execution.ts'
import type { Summary } from './sweep.ts'

interface Context {
  app: { version: string }
  location: { directory: string; workspaceID?: string }
  options?: Record<string, unknown>
  session?: unknown
  event: { subscribe(options: { types: string[]; signal: AbortSignal }): AsyncIterable<Change> }
  rpc: {
    register(
      definition: typeof rpc,
      handlers: {
        preview: (q: Query, context?: { signal: AbortSignal }) => Promise<Result>
        status: (q: unknown) => Promise<Summary>
        stats: (q: unknown) => Promise<Stats>
        maintenance: (q: unknown, context?: { signal: AbortSignal }) => Promise<Summary | { state: 'busy' }>
      },
    ): Promise<{ dispose(): Promise<void> }>
  }
}
// Worker factories belong to one installation. Unlike the execution lock
// and cooldown in execution.ts, only the registry spans plugin versions.
const key = Symbol.for('opencode-subagent-gc.pools.v1')
const pools = ((globalThis as typeof globalThis & { [key]?: Map<string, Pool> })[key] ??= new Map<
  string,
  Pool
>())

function openScope(directory: string) {
  const path = import.meta.path
  let pool = pools.get(path)
  if (!pool) {
    pool = new Pool(undefined, () => pools.delete(path))
    pools.set(path, pool)
  }
  return new Scope(directory, pool)
}

type Gate = { ok: boolean; reason: Summary['reason'] }

// The V2 context has no config provenance. Require an explicit local entry
// in the user's global files, never merely an entry from the project.
function configEntryListed(plugins: unknown): boolean {
  const entry = import.meta.path
  const packageRoot = dirname(dirname(entry))
  return (
    Array.isArray(plugins) &&
    plugins.some(
      (p) =>
        p === entry ||
        p === dirname(entry) ||
        (p === packageRoot && entry === join(packageRoot, 'src/server.ts') && packageRoot !== '/'),
    )
  )
}

// Global OpenCode reads both opencode.json and opencode.jsonc. Check both, skip only
// nonexistent files, and fail closed if any existing file is unsafe or unparsable.
// Memoize parsed config results by lstat fingerprint only: lstat runs on every call
// (no file reads or JSON parse on cache hit), so any content write, chmod, rename,
// or child add/remove in the config directory changes ctimeMs/ino/dir metadata and
// invalidates immediately on the very next check with no time-based grace window.
export function createEnablementCache(
  readText: (file: string) => string = (file) => readFileSync(file, 'utf8'),
): () => Gate {
  let lastKey: string | undefined
  let lastGate: Gate | undefined

  const fields = (st: { ino: number; size: number; mtimeMs: number; ctimeMs: number; mode: number; uid: number }) =>
    [st.ino, st.size, st.mtimeMs, st.ctimeMs, st.mode, st.uid]

  return () => {
    const config = join(homedir(), '.config')
    const dirPath = join(config, 'opencode')
    const envVals = [
      process.env.XDG_CONFIG_HOME ?? '',
      process.env.OPENCODE_CONFIG ?? '',
      process.env.OPENCODE_CONFIG_DIR ?? '',
      process.env.OPENCODE_CONFIG_CONTENT ?? '',
    ]

    let dirFields: unknown = 'absent'
    try {
      dirFields = fields(lstatSync(dirPath))
    } catch (err) {
      if ((err as { code?: string })?.code !== 'ENOENT') return { ok: false, reason: 'config-unreadable' }
    }

    const entries: Array<{ file: string; stat: FsStat | null }> = []
    const statKey: unknown[] = [envVals, dirFields]
    for (const name of ['opencode.json', 'opencode.jsonc']) {
      const file = join(dirPath, name)
      try {
        const st = lstatSync(file)
        entries.push({ file, stat: st })
        statKey.push(fields(st))
      } catch (err) {
        if ((err as { code?: string })?.code === 'ENOENT') {
          entries.push({ file, stat: null })
          statKey.push('absent')
        } else {
          return { ok: false, reason: 'config-unreadable' }
        }
      }
    }

    const key = JSON.stringify(statKey)
    if (lastGate !== undefined && key === lastKey) return lastGate

    const overridden =
      (envVals[0] !== '' && envVals[0] !== config) ||
      envVals[1] !== '' ||
      envVals[2] !== '' ||
      envVals[3] !== ''

    let gate: Gate
    if (overridden) {
      gate = { ok: false, reason: 'config-override' }
    } else {
      let foundSafeFile = false
      let foundListed = false
      let fail: Gate | null = null
      for (const entry of entries) {
        const st = entry.stat
        if (st === null) continue
        if (
          !st.isFile() ||
          realpathSync(entry.file) !== entry.file ||
          st.uid !== process.getuid!() ||
          (st.mode & 0o022) !== 0 ||
          st.size > 2 ** 20
        ) {
          fail = { ok: false, reason: 'config-unsafe' }
          break
        }
        try {
          const parsed = Bun.JSONC.parse(readText(entry.file)) as { plugins?: unknown }
          foundSafeFile = true
          if (configEntryListed(parsed?.plugins)) foundListed = true
        } catch {
          fail = { ok: false, reason: 'config-unreadable' }
          break
        }
      }
      if (fail) gate = fail
      else if (foundListed) gate = { ok: true, reason: 'none' }
      else gate = { ok: false, reason: foundSafeFile ? 'entry-missing' : 'config-missing' }
    }

    lastKey = key
    lastGate = gate
    return gate
  }
}

const sharedEnablementCache = createEnablementCache()

function enablement(): Gate {
  return sharedEnablementCache()
}

function enabled() {
  try {
    return enablement().ok
  } catch {
    return false
  }
}

function locality(ctx: Context): Gate {
  try {
    const en = enablement()
    if (!en.ok) return en
    if (ctx.app.version !== '2.6.6' && ctx.app.version !== '2.6.7') return { ok: false, reason: 'host-version' }
    const { directory, workspaceID } = ctx.location
    if (workspaceID != null) return { ok: false, reason: 'remote-workspace' }
    if (Object.keys(ctx.options ?? {}).length) return { ok: false, reason: 'plugin-options' }
    if (!isAbsolute(directory) || realpathSync(directory) !== directory || !statSync(directory).isDirectory())
      return { ok: false, reason: 'directory' }
    return { ok: true, reason: 'none' }
  } catch {
    return { ok: false, reason: 'directory' }
  }
}

function local(ctx: Context) {
  return locality(ctx).ok
}

export default {
  id: rpc.id,
  async setup(ctx: Context) {
    const scope = local(ctx) ? openScope(ctx.location.directory) : undefined
    let controller: AbortController | undefined
    let retry: ReturnType<typeof setTimeout> | undefined
    let closed = false
    const sessions = ctx.session as Sessions | undefined
    const execution = executor(
      ctx.location.directory,
      scope ? sessions : undefined,
      () => !!controller && !closed && local(ctx),
    )
    async function listen(reconnect = true) {
      if (!scope || closed || controller) return
      const ac = (controller = new AbortController())
      try {
        const stream = ctx.event.subscribe({ types: [...events], signal: ac.signal })[Symbol.asyncIterator]()
        let next = stream.next()
        scope.refresh()
        while (!ac.signal.aborted) {
          const message = await next
          if (message.done || ac.signal.aborted) break
          reconnect = true
          if (message.value.type === 'session.moved') execution.cancel()
          scope.event(message.value)
          next = stream.next()
        }
      } catch {
        /* A broken stream invalidates every page from this instance. */
      } finally {
        ac.abort()
        controller = undefined
        execution.cancel()
        scope.invalidate()
        if (!closed && reconnect) retry = setTimeout(() => void listen(false), 1000)
      }
    }
    const registration = await ctx.rpc
      .register(rpc, {
        async status() {
          const summary = execution.status()
          if (summary.state === 'idle' && summary.reason === 'none') {
            const gate = locality(ctx)
            if (!gate.ok) return { ...summary, state: 'disabled' as const, reason: gate.reason }
          }
          return summary
        },
        async stats() {
          return execution.stats()
        },
        async maintenance(q, context) {
          if (!maintenanceInput(q)) throw Error('invalid maintenance request')
          return execution.run('maintenance', context?.signal)
        },
        async preview(q, context) {
          context?.signal.throwIfAborted()
          if (!scope || closed) return { status: 'unavailable', reason: 'offline' }
          if (!controller && q.generation === undefined) {
            clearTimeout(retry)
            void listen()
          }
          if (!controller) return { status: 'unavailable', reason: 'offline' }
          return scope.query(q)
        },
      })
      .catch(async (err) => {
        await scope?.dispose()
        throw err
      })
    void listen()
    execution.schedule()
    return async () => {
      closed = true
      execution.close()
      clearTimeout(retry)
      controller?.abort()
      await Promise.all([scope?.dispose(), registration.dispose()])
    }
  },
}
