import { isAbsolute, join, dirname } from 'node:path'
import { realpathSync, statSync, readFileSync, lstatSync } from 'node:fs'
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

// The V2 context has no config provenance. Require an explicit local entry
// in the user's global file, never merely an entry from the project.
function enabled() {
  const config = join(homedir(), '.config')
  if (process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME !== config) return false
  if (process.env.OPENCODE_CONFIG || process.env.OPENCODE_CONFIG_DIR || process.env.OPENCODE_CONFIG_CONTENT)
    return false
  const file = join(config, 'opencode/opencode.json')
  const stat = lstatSync(file)
  if (
    !stat.isFile() ||
    realpathSync(file) !== file ||
    stat.uid !== process.getuid!() ||
    stat.mode & 0o022 ||
    stat.size > 2 ** 20
  )
    return false
  const { plugins } = Bun.JSONC.parse(readFileSync(file, 'utf8')) as { plugins?: unknown }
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
function local(ctx: Context) {
  const { directory, workspaceID } = ctx.location
  try {
    return (
      (ctx.app.version === '2.6.6' || ctx.app.version === '2.6.7') &&
      workspaceID == null &&
      !Object.keys(ctx.options ?? {}).length &&
      isAbsolute(directory) &&
      realpathSync(directory) === directory &&
      statSync(directory).isDirectory() &&
      enabled()
    )
  } catch {
    return false
  }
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
          return execution.status()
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
