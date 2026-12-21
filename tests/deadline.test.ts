import { expect, test } from 'bun:test'
import { Pool, Scope } from '../src/runtime.ts'
import { fixture } from './fixture.ts'
import { capture } from '../src/identity.ts'
import { EventEmitter } from 'node:events'
import type { Worker } from 'node:worker_threads'

test('already dispatched expiry callback cannot replace an active generation', async () => {
  const db = fixture()
  class FakeWorker extends EventEmitter {
    postMessage(message: unknown) {
      if (message === null) queueMicrotask(() => this.emit('exit', 0))
    }
  }
  const worker = new FakeWorker()
  const scope = new Scope('/lab/work', new Pool(() => worker as unknown as Worker))
  try {
    scope.refresh()
    const row = {
      childID: 'c',
      parent: 'p',
      fork: null,
      decision: 'wait',
      reason: 'success',
      observedAt: Date.now(),
      dueAt: Date.now() + 200,
    }
    let expire!: () => void
    const original = globalThis.setTimeout
    try {
      globalThis.setTimeout = ((cb: () => void, ms: number) => {
        expire = cb
        return original(cb, ms)
      }) as typeof setTimeout
      worker.emit('message', { page: { items: [row], next: null }, base: capture() })
    } finally {
      globalThis.setTimeout = original
    }
    const started = scope.query({})
    if (started.status !== 'scanning') throw Error('no generation')
    expect(scope.query({ generation: started.generation, offset: 100 })).toEqual({
      status: 'unavailable',
      reason: 'offset',
    })
    row.dueAt = Date.now()
    expire()
    expect(scope.query({ generation: started.generation, offset: 0 })).toEqual(started)
  } finally {
    await scope.dispose()
    db.close()
  }
})
