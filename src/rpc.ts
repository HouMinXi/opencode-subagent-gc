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

const uint = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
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
        return valid(value) ? { value } : { issues: [{ message: 'Invalid preview object' }] }
      },
    },
  }
}
const input = schema(
  (v) => exact(v, []) || (exact(v, ['generation', 'offset']) && text(v.generation) && uint(v.offset)),
)
export const rpc = {
  id: 'opencode-subagent-gc',
  events: {},
  methods: { preview: { input, output: schema(validResult) } },
}
