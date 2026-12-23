import { parentPort } from 'node:worker_threads'
import { candidates, confirmed, openReader, quiet, recheck, type Candidate } from './reader.ts'
import { verify } from './identity.ts'

export type Check =
  | { op: 'quiet' }
  | { op: 'page'; after: string | null }
  | { op: 'recheck'; candidate: Candidate; maintenance: boolean }
  | { op: 'confirmed'; candidate: Candidate }

const port = parentPort!
const { db, base } = openReader()
// This worker lives for one sweep. Send cumulative counters, not the evidence.
const history = { historyRows: 0, historyBytes: 0 }
function run(directory: string, request: Check) {
  switch (request.op) {
    case 'quiet':
      return quiet(db)
    case 'page':
      return candidates(db, directory, request.after, Date.now(), history)
    case 'recheck':
      return recheck(db, directory, request.candidate, request.maintenance, Date.now(), history)
    case 'confirmed':
      return confirmed(db, directory, request.candidate)
  }
}

port.on('message', (msg: { directory: string; request: Check } | null) => {
  if (!msg) {
    db.close()
    port.close()
    return
  }
  try {
    verify(base)
    const value = run(msg.directory, msg.request)
    verify(base)
    port.postMessage({ base, value, history })
  } catch {
    port.postMessage(null)
  }
})
