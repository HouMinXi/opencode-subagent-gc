import { expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { utimesSync } from 'node:fs'
import { dirname } from 'node:path'
import plugin, * as serverModule from '../src/server.ts'
import { rpc } from '../src/rpc.ts'
import { events } from '../src/runtime.ts'
import { fixture } from './fixture.ts'

const directory = '/lab/work'
const cfgDir = `${process.env.HOME}/.config`
const opDir = `${cfgDir}/opencode`
const jsonPath = `${opDir}/opencode.json`
const jsoncPath = `${opDir}/opencode.jsonc`
const permitPath = `${cfgDir}/opencode-subagent-gc.json`

type Handlers = Parameters<Parameters<typeof plugin.setup>[0]['rpc']['register']>[1]
type Opts = { hostVersion?: string; workspaceID?: string; options?: Record<string, unknown> }

async function startPlugin(opts: Opts = {}) {
  let handlers!: Handlers
  let removeCalls = 0
  const subscribed: string[] = []
  const dispose = await plugin.setup({
    app: { version: opts.hostVersion ?? '2.6.7' },
    location: {
      directory,
      ...(opts.workspaceID !== undefined ? { workspaceID: opts.workspaceID } : {}),
    },
    ...(opts.options ? { options: opts.options } : {}),
    rpc: {
      async register(_, api) {
        handlers = api
        return { async dispose() {} }
      },
    },
    event: {
      async *subscribe({ types, signal }: { types: string[]; signal: AbortSignal }) {
        subscribed.push(...(types || []))
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        )
      },
    },
    session: {
      async get({ sessionID }: { sessionID: string }) {
        return {
          id: sessionID,
          parentID: 'p',
          projectID: 'p',
          location: { directory },
        }
      },
      async remove() {
        removeCalls++
      },
    },
  })
  return {
    handlers,
    subscribed,
    removeCalls: () => removeCalls,
    dispose,
  }
}

function safeUnlinkIfPresent(path: string) {
  if (existsSync(path)) unlinkSync(path)
}

function resetEnv() {
  // Hard refuse outside the unit.py disposable sandbox HOME before removing anything.
  if (process.env.HOME !== '/lab/home' || homedir() !== '/lab/home') {
    throw Error('refuse test cleanup outside unit.py /lab/home sandbox')
  }
  // Remove only exact test-created files, never recursive-delete a config directory.
  for (const p of [
    jsonPath,
    jsoncPath,
    `${opDir}/real.json`,
    permitPath,
    `${cfgDir}/opencode-subagent-gc.pending`,
  ]) {
    safeUnlinkIfPresent(p)
  }
  // Non-recursive rmdir: refuses to remove the directory if any unexpected file exists.
  for (const dir of [opDir, `${cfgDir}`]) {
    try {
      rmdirSync(dir)
    } catch {
      // Directory absent or already removed; never force-delete unknown contents.
    }
  }
  delete process.env.OPENCODE_CONFIG
  delete process.env.OPENCODE_CONFIG_DIR
  delete process.env.OPENCODE_CONFIG_CONTENT
  delete process.env.XDG_CONFIG_HOME
  mkdirSync(opDir, { recursive: true, mode: 0o700 })
  chmodSync('/lab/home', 0o700)
  chmodSync(cfgDir, 0o700)
  chmodSync(opDir, 0o700)
}

function writeJsonFile(path: string, value: unknown, mode = 0o600) {
  writeFileSync(path, JSON.stringify(value), { mode, flag: 'w' })
  chmodSync(path, mode)
}

function expectValidStatus(s: Record<string, unknown>) {
  const res = rpc.methods.status.output['~standard'].validate(s)
  expect(res).not.toHaveProperty('issues')
}

async function firstPreviewPage(handlers: Handlers) {
  const first = await handlers.preview({})
  if (first.status !== 'scanning') return first
  for (let i = 0; i < 300; i++) {
    const page = await handlers.preview({ generation: first.generation, offset: 0 })
    if (page.status !== 'scanning') return page
    await Bun.sleep(5)
  }
  throw Error('preview scan did not finish')
}

test('status returns schema-valid disabled reasons when config or host gates fail, never deleting', async () => {
  const db = fixture()
  try {
    // 1. No config file at all -> config-missing
    resetEnv()
    rmdirSync(opDir)
    let inst = await startPlugin()
    try {
      const st = await inst.handlers.status({})
      expectValidStatus(st)
      expect(st).toMatchObject({ mode: 'preview', state: 'disabled', reason: 'config-missing' })
      expect((await inst.handlers.maintenance({ confirm: 'one-batch' })).state).toBe('disabled')
      expect(inst.removeCalls()).toBe(0)
    } finally {
      await inst.dispose()
    }

    // 2. Safe file exists, but our plugin is NOT listed in plugins -> entry-missing
    resetEnv()
    writeJsonFile(jsonPath, { plugins: ['some-other-plugin'] })
    inst = await startPlugin()
    try {
      const st = await inst.handlers.status({})
      expectValidStatus(st)
      expect(st).toMatchObject({ mode: 'preview', state: 'disabled', reason: 'entry-missing' })
      expect(inst.removeCalls()).toBe(0)
    } finally {
      await inst.dispose()
    }

    // 3. World/group writable config -> config-unsafe (fail closed)
    resetEnv()
    writeJsonFile(jsonPath, { plugins: ['/repo'] }, 0o666)
    inst = await startPlugin()
    try {
      const st = await inst.handlers.status({})
      expectValidStatus(st)
      expect(st).toMatchObject({ state: 'disabled', reason: 'config-unsafe' })
      expect(inst.removeCalls()).toBe(0)
    } finally {
      await inst.dispose()
    }

    // 4. Symlink config file -> config-unsafe
    resetEnv()
    const realTarget = `${opDir}/real.json`
    writeJsonFile(realTarget, { plugins: ['/repo'] })
    symlinkSync(realTarget, jsonPath)
    inst = await startPlugin()
    try {
      const st = await inst.handlers.status({})
      expectValidStatus(st)
      expect(st).toMatchObject({ state: 'disabled', reason: 'config-unsafe' })
    } finally {
      await inst.dispose()
    }

    // 5. OPENCODE_CONFIG redirect env -> config-override
    resetEnv()
    writeJsonFile(jsonPath, { plugins: ['/repo'] })
    process.env.OPENCODE_CONFIG = '/tmp/elsewhere.json'
    inst = await startPlugin()
    try {
      const st = await inst.handlers.status({})
      expectValidStatus(st)
      expect(st).toMatchObject({ state: 'disabled', reason: 'config-override' })
      expect(inst.removeCalls()).toBe(0)
    } finally {
      await inst.dispose()
      delete process.env.OPENCODE_CONFIG
    }

    // 6. Host version unsupported even with valid config -> host-version
    resetEnv()
    writeJsonFile(jsonPath, { plugins: ['/repo'] })
    inst = await startPlugin({ hostVersion: '2.6.8' })
    try {
      const st = await inst.handlers.status({})
      expectValidStatus(st)
      expect(st).toMatchObject({ state: 'disabled', reason: 'host-version' })
      expect(inst.removeCalls()).toBe(0)
    } finally {
      await inst.dispose()
    }

    // 7. Remote workspace -> remote-workspace
    inst = await startPlugin({ workspaceID: 'ws-remote-1' })
    try {
      const st = await inst.handlers.status({})
      expectValidStatus(st)
      expect(st).toMatchObject({ state: 'disabled', reason: 'remote-workspace' })
    } finally {
      await inst.dispose()
    }

    // 8. Non-empty plugin options -> plugin-options
    inst = await startPlugin({ options: { anything: 1 } })
    try {
      const st = await inst.handlers.status({})
      expectValidStatus(st)
      expect(st).toMatchObject({ state: 'disabled', reason: 'plugin-options' })
    } finally {
      await inst.dispose()
    }
  } finally {
    db.close()
    resetEnv()
  }
})

test('opencode.jsonc alone or alongside opencode.json enables preview while staying delete-safe', async () => {
  const db = fixture()
  try {
    // A. Only opencode.jsonc exists (with real JSONC // comments)
    resetEnv()
    writeFileSync(
      jsoncPath,
      [
        '{',
        '  // comment line intentionally in global opencode.jsonc',
        '  "plugins": ["/repo"],',
        '}',
        '',
      ].join('\n'),
      { mode: 0o600, flag: 'w' },
    )
    chmodSync(jsoncPath, 0o600)
    let inst = await startPlugin()
    try {
      const st = await inst.handlers.status({})
      expectValidStatus(st)
      expect(st).toMatchObject({ mode: 'preview', state: 'idle', reason: 'none' })
      const page = await firstPreviewPage(inst.handlers)
      expect(page.status).toBe('ok')
      expect(inst.removeCalls()).toBe(0)
      expect((await inst.handlers.maintenance({ confirm: 'one-batch' })).state).toBe('disabled')
      expect(inst.removeCalls()).toBe(0)
    } finally {
      await inst.dispose()
    }

    // B. opencode.json exists & safe (plugins: []) but does NOT list plugin; opencode.jsonc DOES list it
    resetEnv()
    writeJsonFile(jsonPath, { plugins: [] })
    writeFileSync(jsoncPath, '{ "plugins": ["/repo"] }', { mode: 0o600 })
    chmodSync(jsoncPath, 0o600)
    inst = await startPlugin()
    try {
      const st = await inst.handlers.status({})
      expectValidStatus(st)
      expect(st).toMatchObject({ mode: 'preview', state: 'idle', reason: 'none' })
    } finally {
      await inst.dispose()
    }

    // C. opencode.json lists plugin, but opencode.jsonc exists with unsafe permissions -> fail closed
    resetEnv()
    writeJsonFile(jsonPath, { plugins: ['/repo'] })
    writeJsonFile(jsoncPath, { plugins: ['/repo'] }, 0o666)
    inst = await startPlugin()
    try {
      const st = await inst.handlers.status({})
      expectValidStatus(st)
      expect(st).toMatchObject({ state: 'disabled', reason: 'config-unsafe' })
      expect(inst.removeCalls()).toBe(0)
    } finally {
      await inst.dispose()
    }
  } finally {
    db.close()
    resetEnv()
  }
})

test('context event subscription excludes unsupported internal event names and package metadata is consistent', async () => {
  const db = fixture()
  try {
    resetEnv()
    writeJsonFile(jsonPath, { plugins: ['/repo'] })
    const inst = await startPlugin()
    try {
      const st = await inst.handlers.status({})
      expectValidStatus(st)
      expect(st).toMatchObject({ state: 'idle', reason: 'none' })
      // Must match what runtime exported and what host receives
      expect(inst.subscribed).not.toContain('session.message.content.updated')
      expect(inst.subscribed).toContain('session.created')
      expect(inst.subscribed).toContain('session.execution.succeeded')
      expect(events).not.toContain('session.message.content.updated')
    } finally {
      await inst.dispose()
    }

    const pkg = JSON.parse(
      readFileSync(import.meta.dir + '/../package.json', 'utf8'),
    ) as {
      version: string
      publishConfig: { registry: string; access: string; tag: string }
    }
    expect(pkg.version).toBe('0.1.0-beta.7')
    expect(pkg.publishConfig.registry).toBe('https://registry.npmjs.org/')
    expect(pkg.publishConfig.access).toBe('public')
    expect(pkg.publishConfig.tag).toBe('beta')
    expect(existsSync(permitPath)).toBe(false)
  } finally {
    db.close()
    resetEnv()
  }
})

test('executor config gate rejects revoked/unsafe config immediately at identical clock time while permit revocation stays immediate', async () => {
  const db = fixture()
  const origNow = Date.now
  const fixedNow = 1_800_000_000_000
  try {
    resetEnv()
    writeJsonFile(jsonPath, { plugins: ['/repo'] })
    let getCalls = 0
    let removeCalls = 0
    let handlers!: Handlers
    const dispose = await plugin.setup({
      app: { version: '2.6.7' },
      location: { directory },
      rpc: {
        async register(_, api) {
          handlers = api
          return { async dispose() {} }
        },
      },
      event: {
        async *subscribe({ signal }: { signal: AbortSignal }) {
          await new Promise<void>((resolve) =>
            signal.addEventListener('abort', () => resolve(), { once: true }),
          )
        },
      },
      session: {
        async get({ sessionID }: { sessionID: string }) {
          getCalls++
          return {
            id: sessionID,
            parentID: 'p',
            projectID: 'p',
            location: { directory: '/elsewhere-not-target' },
          }
        },
        async remove() {
          removeCalls++
        },
      },
    })
    try {
      Date.now = () => fixedNow // never advance clock: any time-TTL cache would wrongly keep serving cached gate
      writeJsonFile(permitPath, {
        mode: 'maintenance',
        directory,
        acceptRisk: 'interrupt-and-recursive-delete',
      }, 0o600)

      // Initial valid config -> admitted batch reaches host session.get
      await handlers.maintenance({ confirm: 'one-batch' })
      const getsAfterFirst = getCalls
      expect(getsAfterFirst).toBeGreaterThan(0)
      expect(removeCalls).toBe(0)

      // chmod-only to 0o666 AND restore mtime to hide mtime-only caches: must block at SAME fixedNow
      const stBefore = (await import('node:fs')).statSync(jsonPath)
      chmodSync(jsonPath, 0o666)
      utimesSync(jsonPath, stBefore.atime, stBefore.mtime)
      const rUnsafe = await handlers.maintenance({ confirm: 'one-batch' })
      expect(rUnsafe).toMatchObject({ state: 'disabled', sent: 0 })
      expect(getCalls).toBe(getsAfterFirst)
      expect(removeCalls).toBe(0)

      // Restore safe mode + remove entry from plugins -> still same fixedNow -> blocked immediately
      writeJsonFile(jsonPath, { plugins: [] }, 0o600)
      utimesSync(jsonPath, stBefore.atime, stBefore.mtime)
      const rUnlisted = await handlers.maintenance({ confirm: 'one-batch' })
      expect(rUnlisted).toMatchObject({ state: 'disabled', sent: 0 })
      expect(getCalls).toBe(getsAfterFirst)
      expect(removeCalls).toBe(0)

      // Permit revocation is uncached too: restore valid config, verify runs again, then revoke permit -> instant stop
      writeJsonFile(jsonPath, { plugins: ['/repo'] }, 0o600)
      await handlers.maintenance({ confirm: 'one-batch' })
      expect(getCalls).toBeGreaterThan(getsAfterFirst)
      safeUnlinkIfPresent(permitPath)
      const beforeRevoke = getCalls
      const rPermit = await handlers.maintenance({ confirm: 'one-batch' })
      expect(rPermit).toMatchObject({ state: 'disabled', sent: 0 })
      expect(getCalls).toBe(beforeRevoke)
      expect(removeCalls).toBe(0)
    } finally {
      Date.now = origNow
      await dispose()
    }
  } finally {
    Date.now = origNow
    db.close()
    resetEnv()
  }
})

test('stat-fingerprint enablement cache avoids repeated reads when unchanged yet invalidates on content, chmod, and new .jsonc file', async () => {
  resetEnv()
  writeJsonFile(jsonPath, { plugins: ['/repo'] }, 0o600)
  try {
    let readCount = 0
    const factory = (serverModule as unknown as { createEnablementCache?: (fn: (f: string) => string) => () => { ok: boolean; reason: string } }).createEnablementCache
    expect(typeof factory, 'server.ts must export createEnablementCache').toBe('function')
    const cachedGate = factory!((file) => {
      readCount++
      return readFileSync(file, 'utf8')
    })

    // 20 consecutive checks with unchanged files -> read config text only on first check
    for (let i = 0; i < 20; i++) {
      const g = cachedGate()
      expect(g).toMatchObject({ ok: true, reason: 'none' })
    }
    expect(readCount).toBe(1)

    // chmod-only to 0o666 with mtime restored -> invalidates immediately, reads again once
    const st0 = (await import('node:fs')).statSync(jsonPath)
    chmodSync(jsonPath, 0o666)
    utimesSync(jsonPath, st0.atime, st0.mtime)
    expect(cachedGate()).toMatchObject({ ok: false, reason: 'config-unsafe' })
    expect(readCount).toBe(1) // fail-closed on unsafe stat before reading content
    for (let i = 0; i < 5; i++) expect(cachedGate().ok).toBe(false)

    // Adding a brand-new .jsonc (unsafe mode 0o666) invalidates via directory metadata -> config-unsafe immediately
    chmodSync(jsonPath, 0o600)
    expect(cachedGate().ok).toBe(true)
    writeJsonFile(jsoncPath, { plugins: ['/repo'] }, 0o666)
    expect(cachedGate()).toMatchObject({ ok: false, reason: 'config-unsafe' })

    // Fix .jsonc to 0o600 valid -> cached ok:true restored without re-reading unchanged .json
    writeJsonFile(jsoncPath, { plugins: ['/repo'] }, 0o600)
    expect(cachedGate()).toMatchObject({ ok: true, reason: 'none' })
    const countAfterFix = readCount
    for (let i = 0; i < 20; i++) expect(cachedGate().ok).toBe(true)
    expect(readCount).toBe(countAfterFix) // 0 additional reads across 20 cached checks
  } finally {
    resetEnv()
  }
})
