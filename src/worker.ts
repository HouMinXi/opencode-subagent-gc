import { openReader, batch, type Request } from './reader.ts'
import { verify } from './identity.ts'
import { parentPort } from 'node:worker_threads'

if (!parentPort) throw Error('requires worker')
const port = parentPort
let reader: ReturnType<typeof openReader> | undefined
port.on('message', (req: Request | null) => {
  try {
    if (!req) {
      reader?.db.close()
      port.close()
      return
    }
    reader ??= openReader()
    verify(reader.base)
    const page = batch(reader.db, req)
    verify(reader.base)
    port.postMessage({ page, base: reader.base })
  } catch {
    reader?.db.close()
    port.postMessage(null)
    port.close()
  }
})
