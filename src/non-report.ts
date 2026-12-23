const TEXT_LIMIT = 256 * 1024

const RESTART_TEXT =
  'The server restarted while you were working. Continue from where you left off without repeating completed work.'
const LENGTH_TEXT =
  'Your last response hit the output token limit (stop reason: length). Do not apologize, recap, or repeat yourself. Break the remaining work into smaller pieces.'
const RESTART_DESC = 'Continuing after restart'

const NUDGE_HEAD = '[SYSTEM REMINDER - SELF-IMPROVEMENT NUDGE]\n'
const NUDGE_TAIL =
  '\n- 쓰지 않는 것이 기본입니다. 일회성 작업이면 사용자에게 한 줄로 근거를 남기고 넘어갑니다.\n' +
  '- 조용히 무시하는 것은 금지 (AGENTS.md 셀프개선 규칙)'
const NUDGE_READONLY_AFTER =
  '회가 쌓였습니다. 조사·디버깅 끝에 얻은 기법(원인을 좁힌 방법, 확인 절차)이 있는지 이 턴에서 응답하세요:\n' +
  '- 다음에도 쓸 조사·디버깅 기법이 있다면 → `distill_skill` 툴 호출 또는 `skill-distiller` 스킬 로드'
const NUDGE_EDITS_AFTER =
  '누적됐고 아직 스킬로 증류되지 않았습니다. 지금 이 턴에서 반드시 응답하세요:\n' +
  '- 재사용 가능한 기법이 있다면 → `distill_skill` 툴 호출 또는 `skill-distiller` 스킬 로드'

const REMINDER_HEAD =
  "<system-reminder>\nYour next step: call ctx_reduce on the outputs you've already used ("
const REMINDER_TAIL = '). Then continue your task.\n</system-reminder>'
const REMINDER_SUMMARY =
  /^(?:spent tool outputs|1 spent tool output|(?:[2-9]|[1-9][0-9]+) spent tool outputs) \(~(?:0|[1-9][0-9]*)k tokens\)$/
const DECIMAL = /^(?:0|[1-9][0-9]*)$/
const PARENT_ID = /^ses_[A-Za-z0-9]{8,}$/
const CONTROL = /[\u0000-\u001f\u007f\\]/

const hasOwn = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k)
const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

function exactKeys(o: Record<string, unknown>, keys: string[]) {
  const own = Object.keys(o)
  return own.length === keys.length && keys.every((k) => hasOwn(o, k))
}

function validTime(o: Record<string, unknown>, at: number, now: number) {
  if (!Number.isSafeInteger(at) || at < 0 || at > now) return false
  const time = o.time
  return (
    isObject(time) && exactKeys(time, ['created']) && typeof time.created === 'number' && time.created === at
  )
}

function absolute(p: unknown): p is string {
  if (typeof p !== 'string' || !p.startsWith('/') || CONTROL.test(p)) return false
  return (
    p === '/' ||
    p
      .slice(1)
      .split('/')
      .every((x) => x !== '' && x !== '.' && x !== '..')
  )
}

function displayPath(p: string, directory: string) {
  if (directory === '/') return p.slice(1)
  const prefix = directory + '/'
  return p.startsWith(prefix) ? p.slice(prefix.length) : p
}

function validInstructionText(text: string, paths: string[]) {
  if (Buffer.byteLength(text, 'utf8') > TEXT_LIMIT) return false
  if (text.includes('\0')) return false
  if (/<\/?background-result/i.test(text)) return false
  let pos = 0
  for (let i = 0; i < paths.length; i++) {
    if (i > 0) {
      if (!text.startsWith('\n\n', pos)) return false
      pos += 2
    }
    const header = `Instructions from: ${paths[i]}\n`
    if (!text.startsWith(header, pos)) return false
    pos += header.length
    const boundary = i + 1 < paths.length ? text.indexOf('\n\nInstructions from: ', pos) : -1
    const end = boundary < 0 ? text.length : boundary
    const body = text.slice(pos, end)
    if (!body || /(?:^|\n)Instructions from: /.test(body)) return false
    pos = end
  }
  return pos === text.length
}

function matchesNudge(text: string, parent: string) {
  if (!PARENT_ID.test(parent)) return false
  const prefix = parent.slice(0, 12)
  const readonlyHead = `${NUDGE_HEAD}세션 ${prefix}…에서 마지막 증류·권유 이후 파일 편집 없이 도구 호출 `
  const readonlyTail = NUDGE_READONLY_AFTER + NUDGE_TAIL
  if (text.startsWith(readonlyHead) && text.endsWith(readonlyTail)) {
    const middle = text.slice(readonlyHead.length, text.length - readonlyTail.length)
    if (DECIMAL.test(middle)) return true
  }
  const editsHead = `${NUDGE_HEAD}세션 ${prefix}…에서 마지막 증류·권유 이후 도구 호출 `
  const editsTail = NUDGE_EDITS_AFTER + NUDGE_TAIL
  if (text.startsWith(editsHead) && text.endsWith(editsTail)) {
    const middle = text.slice(editsHead.length, text.length - editsTail.length)
    return /^(?:0|[1-9][0-9]*)회·파일 편집 (?:0|[1-9][0-9]*)회 $/.test(middle)
  }
  return false
}

function matchesReminder(text: string) {
  if (!text.startsWith(REMINDER_HEAD) || !text.endsWith(REMINDER_TAIL)) return false
  const middle = text.slice(REMINDER_HEAD.length, text.length - REMINDER_TAIL.length)
  return REMINDER_SUMMARY.test(middle)
}

export function isKnownNonReport(
  o: Record<string, unknown>,
  at: number,
  directory: string,
  parent: string,
  now: number,
): boolean {
  if (!validTime(o, at, now)) return false
  const text = o.text
  if (typeof text !== 'string') return false

  if (exactKeys(o, ['time', 'text'])) return matchesReminder(text) || text === LENGTH_TEXT

  if (exactKeys(o, ['time', 'text', 'description']))
    return o.description === 'self-improving-skills nudge' && matchesNudge(text, parent)

  if (!exactKeys(o, ['time', 'text', 'metadata', 'description'])) return false
  if (!isObject(o.metadata)) return false

  if (
    exactKeys(o.metadata, ['notice']) &&
    o.metadata.notice === 'restart' &&
    o.description === RESTART_DESC &&
    text === RESTART_TEXT
  )
    return true

  if (!exactKeys(o.metadata, ['instruction']) || !isObject(o.metadata.instruction)) return false
  const instruction = o.metadata.instruction
  if (!exactKeys(instruction, ['paths'])) return false
  const paths = instruction.paths
  if (!absolute(directory) || !Array.isArray(paths) || !paths.length) return false
  if (!paths.every((p) => absolute(p) && /\/(AGENTS|CLAUDE)\.md$/.test(p))) return false
  const expected = 'Loaded ' + paths.map((p) => displayPath(p, directory)).join(', ')
  return o.description === expected && validInstructionText(text, paths)
}
