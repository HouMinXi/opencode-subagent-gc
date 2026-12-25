import { decisions, reasons, type Item } from './policy.ts'

export type Query = { generation?: never; offset?: never } | { generation: string; offset: number }
export type Summary = ReturnType<typeof summarize>
export type Result =
  | { status: 'unavailable'; reason: 'offline' | 'offset' | 'stale' }
  | { status: 'scanning'; generation: string }
  | {
      status: 'ok'
      generation: string
      startedAt: number
      finishedAt: number
      total: number
      counts: Summary
      items: Item[]
      nextOffset: number | null
    }

export function summarize(items: Item[]) {
  const byDecision = Object.fromEntries(decisions.map((k) => [k, 0]))
  const byReason = Object.fromEntries(reasons.map((k) => [k, 0]))
  for (const item of items) {
    byDecision[item.decision]++
    byReason[item.reason]++
  }
  return { byDecision, byReason }
}

const uint = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
const text = (s: unknown) => typeof s === 'string' && s.length > 0
function exact(obj: unknown, keys: readonly string[]): obj is Record<string, unknown> {
  return (
    !!obj &&
    typeof obj === 'object' &&
    !Array.isArray(obj) &&
    Object.keys(obj).length === keys.length &&
    keys.every((k) => Object.hasOwn(obj, k))
  )
}
function validItem(i: unknown) {
  return (
    exact(i, ['childID', 'reason', 'decision', 'observedAt', 'dueAt']) &&
    text(i.childID) &&
    reasons.some((k) => k === i.reason) &&
    decisions.some((k) => k === i.decision) &&
    uint(i.observedAt) &&
    (i.dueAt === null || uint(i.dueAt))
  )
}
function validResult(v: unknown) {
  if (exact(v, ['status', 'reason']) && v.status === 'unavailable')
    return ['offline', 'offset', 'stale'].some((k) => k === v.reason)
  if (exact(v, ['status', 'generation']) && v.status === 'scanning') return text(v.generation)
  if (
    !exact(v, ['status', 'generation', 'startedAt', 'finishedAt', 'total', 'counts', 'items', 'nextOffset'])
  )
    return false
  const { counts } = v
  return (
    v.status === 'ok' &&
    text(v.generation) &&
    uint(v.startedAt) &&
    uint(v.finishedAt) &&
    uint(v.total) &&
    exact(counts, ['byDecision', 'byReason']) &&
    exact(counts.byDecision, decisions) &&
    exact(counts.byReason, reasons) &&
    [...Object.values(counts.byDecision), ...Object.values(counts.byReason)].every(uint) &&
    Array.isArray(v.items) &&
    v.items.length <= 100 &&
    v.items.every(validItem) &&
    (v.nextOffset === null || uint(v.nextOffset))
  )
}
function schema(valid: (v: unknown) => boolean) {
  return {
    '~standard': {
      version: 1 as const,
      vendor: 'opencode-subagent-gc',
      validate(value: unknown) {
        return valid(value) ? { value } : { issues: [{ message: 'Invalid subagent GC request or response' }] }
      },
    },
  }
}
const input = schema(
  (v) => exact(v, []) || (exact(v, ['generation', 'offset']) && text(v.generation) && uint(v.offset)),
)
function validSummary(v: unknown): v is import('./sweep.ts').Summary {
  const counts = ['examined', 'skipped', 'sent', 'confirmed', 'unknown']
  if (!exact(v, ['state', 'mode', 'reason', 'more', ...counts]) || !counts.every((k) => uint(v[k])))
    return false
  return (
    ['auto', 'preview', 'maintenance'].some((m) => v.mode === m) &&
    typeof v.more === 'boolean' &&
    text(v.state) &&
    text(v.reason) &&
    [
      'running/none',
      'idle/none',
      'disabled/permission',
      'disabled/config-override',
      'disabled/config-unsafe',
      'disabled/config-unreadable',
      'disabled/config-missing',
      'disabled/entry-missing',
      'disabled/host-version',
      'disabled/remote-workspace',
      'disabled/plugin-options',
      'disabled/directory',
      'blocked/pending',
      'stopped/cancelled',
      'stopped/occupied',
      'stopped/deadline',
      'stopped/check',
    ].includes(`${v.state}/${v.reason}`) &&
    Number(v.examined) === Number(v.skipped) + Number(v.sent) &&
    Number(v.sent) === Number(v.confirmed) + Number(v.unknown)
  )
}
function validCounters(
  v: Record<string, unknown>,
): v is Record<string, unknown> & { batches: number; sent: number; confirmed: number } {
  return uint(v.batches) && uint(v.sent) && uint(v.confirmed) && v.confirmed <= v.sent
}
function validStats(v: unknown) {
  if (!exact(v, ['batches', 'sent', 'confirmed', 'last', 'process'])) return false
  const total = v.process
  if (
    total !== null &&
    (!exact(total, ['epoch', 'batches', 'sent', 'confirmed']) ||
      !text(total.epoch) ||
      !validCounters(total) ||
      total.batches === 0)
  )
    return false
  if (!validCounters(v)) return false
  const { batches, sent, confirmed, last } = v
  if (batches === 0) return last === null && sent === 0
  const reasons = ['ancestorBusy', 'ineligible', 'ownership', 'changed']
  const numbers = [
    ...reasons,
    'prepared',
    'pageMs',
    'recheckMs',
    'removeMs',
    'elapsedMs',
    'historyRows',
    'historyBytes',
    'noticeHolds',
  ]
  if (!exact(last, [...numbers, 'backlog', 'summary']) || !numbers.every((k) => uint(last[k]))) return false
  const s = last.summary
  return (
    typeof last.backlog === 'boolean' &&
    Number(last.noticeHolds) <= Number(last.ineligible) &&
    validSummary(s) &&
    s.mode !== 'preview' &&
    ['idle', 'stopped', 'blocked'].includes(s.state) &&
    reasons.reduce((n, k) => n + Number(last[k]), 0) === s.skipped &&
    s.sent <= sent &&
    s.confirmed <= confirmed
  )
}
export const maintenanceInput = (v: unknown) => exact(v, ['confirm']) && v.confirm === 'one-batch'
export const rpc = {
  id: 'opencode-subagent-gc',
  events: {},
  methods: {
    preview: { input, output: schema(validResult) },
    status: { input: schema((v) => exact(v, [])), output: schema(validSummary) },
    stats: { input: schema((v) => exact(v, [])), output: schema(validStats) },
    maintenance: {
      input: schema(maintenanceInput),
      output: schema((v) => validSummary(v) || (exact(v, ['state']) && v.state === 'busy')),
    },
  },
}
