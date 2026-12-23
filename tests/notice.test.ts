import { expect, test } from 'bun:test'
import { fixture, delivery } from './fixture.ts'
import { batch } from '../src/reader.ts'

const PARENT = 'p'
const NUDGE_PARENT = 'ses_12345678abcdefgh'

const RESTART_TEXT =
  'The server restarted while you were working. Continue from where you left off without repeating completed work.'
const LENGTH_TEXT =
  'Your last response hit the output token limit (stop reason: length). Do not apologize, recap, or repeat yourself. Break the remaining work into smaller pieces.'
const NUDGE_HEAD = '[SYSTEM REMINDER - SELF-IMPROVEMENT NUDGE]\n'
const NUDGE_TAIL =
  '\n- 쓰지 않는 것이 기본입니다. 일회성 작업이면 사용자에게 한 줄로 근거를 남기고 넘어갑니다.\n' +
  '- 조용히 무시하는 것은 금지 (AGENTS.md 셀프개선 규칙)'
const NUDGE_READONLY =
  NUDGE_HEAD +
  '세션 ses_12345678…에서 마지막 증류·권유 이후 파일 편집 없이 도구 호출 7회가 쌓였습니다. ' +
  '조사·디버깅 끝에 얻은 기법(원인을 좁힌 방법, 확인 절차)이 있는지 이 턴에서 응답하세요:\n' +
  '- 다음에도 쓸 조사·디버깅 기법이 있다면 → `distill_skill` 툴 호출 또는 `skill-distiller` 스킬 로드' +
  NUDGE_TAIL
const NUDGE_EDITS =
  NUDGE_HEAD +
  '세션 ses_12345678…에서 마지막 증류·권유 이후 도구 호출 5회·파일 편집 2회 ' +
  '누적됐고 아직 스킬로 증류되지 않았습니다. 지금 이 턴에서 반드시 응답하세요:\n' +
  '- 재사용 가능한 기법이 있다면 → `distill_skill` 툴 호출 또는 `skill-distiller` 스킬 로드' +
  NUDGE_TAIL

function magicReminder(outputs: number, tokens: number) {
  const label = outputs === 1 ? '1 spent tool output' : `${outputs} spent tool outputs`
  return (
    '<system-reminder>\n' +
    `Your next step: call ctx_reduce on the outputs you've already used (${label} (~${tokens}k tokens)). Then continue your task.\n` +
    '</system-reminder>'
  )
}

function restart(time = 310) {
  return {
    time: { created: time },
    text: RESTART_TEXT,
    metadata: { notice: 'restart' },
    description: 'Continuing after restart',
  }
}

function instructions(paths: string[], description: string, body: string, time = 310) {
  const text = paths.map((p, i) => `${i === 0 ? '' : '\n\n'}Instructions from: ${p}\n${body}`).join('')
  return {
    time: { created: time },
    text,
    metadata: { instruction: { paths } },
    description,
  }
}

function read(db: ReturnType<typeof fixture>, now = 350, directory = '/lab/work') {
  db.exec('pragma query_only=on')
  try {
    return batch(db, { directory, after: null }, now).items.find((i) => i.childID === 'c')
  } finally {
    db.exec('pragma query_only=off')
  }
}

function add(db: ReturnType<typeof fixture>, seq: number, time: number, data: unknown, session = PARENT) {
  db.run('insert into session_message values(?,?,?,?,?)', [
    session,
    seq,
    'synthetic',
    time,
    typeof data === 'string' ? data : JSON.stringify(data),
  ])
}

function renameParent(db: ReturnType<typeof fixture>, id: string) {
  db.run("update session_v2 set id=? where id='p'", [id])
  db.run("update session_v2 set parent_id=? where id='c'", [id])
  db.run("update session_message set session_id=? where session_id='p'", [id])
}

function expectDelivered(
  db: ReturnType<typeof fixture>,
  name: string,
  data: unknown,
  expected: { decision: string; reason: string },
  session = PARENT,
) {
  db.exec('savepoint sample')
  try {
    add(db, 2, 310, data, session)
    expect(read(db), name).toMatchObject(expected)
  } finally {
    db.exec('rollback to sample; release sample')
  }
}

function expectInbox(
  db: ReturnType<typeof fixture>,
  name: string,
  payload: string,
  expected: { decision: string; reason: string },
) {
  db.exec('savepoint sample')
  try {
    db.run("insert into session_inbox values('p','synthetic',?)", [payload])
    expect(read(db), name).toMatchObject(expected)
  } finally {
    db.exec('rollback to sample; release sample')
  }
}

const holdNotice = { decision: 'hold', reason: 'notice' }
const holdBusy = { decision: 'hold', reason: 'busy' }
const candidateFailure = { decision: 'candidate', reason: 'failure' }

test('outstanding background work blocks only the child named in the report', () => {
  const db = fixture()
  try {
    // OpenCode may report running in the header after the child task completed.
    const pendingWork = (id: string) => {
      const report = JSON.parse(delivery(id, 'running'))
      report.metadata.state = 'completed'
      return JSON.stringify(report)
    }
    expectDelivered(db, 'other child', pendingWork('sibling'), candidateFailure)
    expectDelivered(db, 'same child', pendingWork('c'), holdNotice)
    expectInbox(db, 'same child pending', pendingWork('c'), holdBusy)
    expectInbox(db, 'other child pending', pendingWork('sibling'), candidateFailure)
    db.exec(`update session_v2 set idle_outcome='succeeded' where id='c';
      update session_message set data='{"outcome":"succeeded"}' where session_id='c';
      insert into session_message values('c',0,'idle',80,'{"outcome":"succeeded"}')`)
    db.run("update session_message set data=? where session_id='p'", [pendingWork('c')])
    add(db, 2, 320, delivery('c', 'completed'))
    expect(read(db, 4_000_000)).toMatchObject(holdNotice)
    db.run("update session_message set data=? where session_id='p' and seq=1", [delivery('c', 'completed')])
    expect(read(db, 4_000_000)).toMatchObject({ decision: 'candidate', reason: 'success' })
  } finally {
    db.close()
  }
})

test('recognized non-report templates are skipped without becoming receipts', () => {
  const db = fixture()
  try {
    expect(read(db)).toMatchObject(candidateFailure)
    const paths = ['/lab/work/AGENTS.md', '/etc/CLAUDE.md']
    const templates: Array<[unknown, number]> = [
      [restart(310), 310],
      [{ time: { created: 311 }, text: magicReminder(17, 23) }, 311],
      [
        {
          time: { created: 312 },
          text: NUDGE_READONLY,
          description: 'self-improving-skills nudge',
        },
        312,
      ],
      [instructions(paths, 'Loaded AGENTS.md, /etc/CLAUDE.md', 'body', 313), 313],
    ]
    renameParent(db, NUDGE_PARENT)
    for (const [i, [data, time]] of templates.entries()) {
      db.exec('savepoint template')
      try {
        add(db, 2 + i, time, data, NUDGE_PARENT)
        expect(read(db), JSON.stringify(data)).toMatchObject(candidateFailure)
      } finally {
        db.exec('rollback to template; release template')
      }
    }
    // Composition runs on the nudge parent so the prefix check and parent match agree.
    for (const [i, [data, time]] of templates.entries()) add(db, 2 + i, time, data, NUDGE_PARENT)
    add(
      db,
      10,
      320,
      {
        metadata: { source: 'shell' },
        text: 'The following shell command was executed by the user:',
      },
      NUDGE_PARENT,
    )
    expect(read(db)).toMatchObject(candidateFailure)
  } finally {
    db.close()
  }
})

test('restart template requires exact shape, matching time and no duplicate keys', () => {
  const db = fixture()
  try {
    const cases: Array<[string, unknown]> = [
      [
        'missing time',
        {
          text: RESTART_TEXT,
          metadata: { notice: 'restart' },
          description: 'Continuing after restart',
        },
      ],
      ['mismatched time', { ...restart(311), time: { created: 311 } }],
      ['extra time key', { ...restart(), time: { created: 310, other: 1 } }],
      ['unknown notice', { ...restart(), metadata: { notice: 'repl-reset' } }],
      ['notice plus source', { ...restart(), metadata: { notice: 'restart', source: 'subagent' } }],
      ['notice plus childID', { ...restart(), metadata: { notice: 'restart', childID: 'c' } }],
      ['wrong description', { ...restart(), description: 'Continuing after restart.' }],
      ['changed suffix', { ...restart(), text: RESTART_TEXT + ' extra' }],
      [
        'background tag in text',
        { ...restart(), text: RESTART_TEXT + '\n<background-result kind="subagent">' },
      ],
      ['extra top-level field', { ...restart(), extra: true }],
      ['actual NUL after valid JSON', JSON.stringify(restart(310)) + '\0'],
      ['garbage suffix after valid JSON', JSON.stringify(restart(310)) + 'garbage'],
      [
        'duplicate metadata keys',
        `{"time":{"created":310},"text":${JSON.stringify(RESTART_TEXT)},"metadata":{"notice":"restart"},"metadata":{"notice":"restart"},"description":"Continuing after restart"}`,
      ],
    ]
    for (const [name, data] of cases) expectDelivered(db, name, data, holdNotice)
  } finally {
    db.close()
  }
})

test('instruction template accepts only AGENTS.md and CLAUDE.md paths within bounds', () => {
  const db = fixture()
  try {
    const ok = instructions(['/lab/work/AGENTS.md'], 'Loaded AGENTS.md', 'x'.repeat(80 * 1024))
    expectDelivered(db, 'long valid body', ok, candidateFailure)

    const paths = ['/lab/work/AGENTS.md', '/etc/CLAUDE.md']
    const cases: Array<[string, unknown]> = [
      ['empty paths', instructions([], 'Loaded ', 'body')],
      ['relative path', instructions(['AGENTS.md'], 'Loaded AGENTS.md', 'body')],
      ['a.md path', instructions(['/lab/work/a.md'], 'Loaded a.md', 'body')],
      [
        'embedded report',
        instructions(['/lab/work/AGENTS.md'], 'Loaded AGENTS.md', JSON.parse(delivery('c')).text),
      ],
      ['other filename', instructions(['/etc/other.md'], 'Loaded /etc/other.md', 'body')],
      ['control in path', instructions(['/lab/work/x\n/AGENTS.md'], 'Loaded x\n/AGENTS.md', 'body')],
      [
        'extra metadata',
        {
          ...instructions(paths, 'Loaded AGENTS.md, /etc/CLAUDE.md', 'body'),
          metadata: { instruction: { paths }, notice: 'restart' },
        },
      ],
      [
        'extra instruction key',
        {
          ...instructions(paths, 'Loaded AGENTS.md, /etc/CLAUDE.md', 'body'),
          metadata: { instruction: { paths, other: 1 } },
        },
      ],
      ['wrong description', instructions(paths, 'Loaded /lab/work/AGENTS.md, /etc/CLAUDE.md', 'body')],
      [
        'wrong header path',
        {
          ...instructions(paths, 'Loaded AGENTS.md, /etc/CLAUDE.md', 'body'),
          text: `Instructions from: /etc/CLAUDE.md\nbody\n\nInstructions from: /lab/work/AGENTS.md\nbody`,
        },
      ],
      [
        'missing header',
        { ...instructions(paths, 'Loaded AGENTS.md, /etc/CLAUDE.md', 'body'), text: 'body' },
      ],
      [
        'above new byte limit',
        instructions(['/lab/work/AGENTS.md'], 'Loaded AGENTS.md', 'x'.repeat(256 * 1024)),
      ],
      [
        'missing time',
        { ...instructions(['/lab/work/AGENTS.md'], 'Loaded AGENTS.md', 'body'), time: undefined },
      ],
    ]
    for (const [name, data] of cases) expectDelivered(db, name, data, holdNotice)
  } finally {
    db.close()
  }
})

test('output limit continuation notice requires the exact time/text template', () => {
  const db = fixture()
  try {
    expectDelivered(db, 'exact notice', { time: { created: 310 }, text: LENGTH_TEXT }, candidateFailure)
    const cases: Array<[string, unknown]> = [
      ['missing time', { text: LENGTH_TEXT }],
      ['mismatched time', { time: { created: 311 }, text: LENGTH_TEXT }],
      ['extra time key', { time: { created: 310, other: 1 }, text: LENGTH_TEXT }],
      ['extra description', { time: { created: 310 }, text: LENGTH_TEXT, description: 'notice' }],
      ['extra metadata', { time: { created: 310 }, text: LENGTH_TEXT, metadata: {} }],
      ['missing final period', { time: { created: 310 }, text: LENGTH_TEXT.slice(0, -1) }],
      ['truncated', { time: { created: 310 }, text: LENGTH_TEXT.slice(0, 40) }],
      ['approximate wording', { time: { created: 310 }, text: LENGTH_TEXT.replace('smaller', 'small') }],
      [
        'different stop reason',
        { time: { created: 310 }, text: LENGTH_TEXT.replace('length', 'max_tokens') },
      ],
      ['extra newline', { time: { created: 310 }, text: LENGTH_TEXT + '\n' }],
    ]
    for (const [name, data] of cases) expectDelivered(db, name, data, holdNotice)
  } finally {
    db.close()
  }
})

test('large instruction messages require exact paths, boundaries and non-empty blocks', () => {
  const db = fixture()
  try {
    const single = ['/lab/work/AGENTS.md']
    expectDelivered(
      db,
      'large single path',
      instructions(single, 'Loaded AGENTS.md', 'x'.repeat(110 * 1024)),
      candidateFailure,
    )

    const paths = ['/lab/work/AGENTS.md', '/etc/CLAUDE.md']
    const multi = instructions(paths, 'Loaded AGENTS.md, /etc/CLAUDE.md', 'y'.repeat(60 * 1024))
    expect(Buffer.byteLength(multi.text)).toBeGreaterThan(100 * 1024)
    expectDelivered(db, 'large multi path', multi, candidateFailure)

    const header = 'Instructions from: /lab/work/AGENTS.md\n'
    const exactBody = 'x'.repeat(256 * 1024 - Buffer.byteLength(header))
    const exact = {
      time: { created: 310 },
      text: header + exactBody,
      metadata: { instruction: { paths: single } },
      description: 'Loaded AGENTS.md',
    }
    expect(Buffer.byteLength(exact.text)).toBe(256 * 1024)
    expectDelivered(db, 'exactly 256KiB', exact, candidateFailure)
    expectDelivered(db, '256KiB plus one byte', { ...exact, text: exact.text + 'x' }, holdNotice)

    const budget = 256 * 1024 - Buffer.byteLength(header)
    const okBody = '中'.repeat(Math.floor(budget / 3))
    expect(okBody.length).toBeLessThan(256 * 1024)
    expectDelivered(db, 'multibyte within byte limit', { ...exact, text: header + okBody }, candidateFailure)
    const overBody = '中'.repeat(Math.floor((256 * 1024) / 3) + 1)
    expect(overBody.length).toBeLessThan(256 * 1024)
    expect(Buffer.byteLength(header + overBody)).toBeGreaterThan(256 * 1024)
    expectDelivered(db, 'multibyte over byte limit', { ...exact, text: header + overBody }, holdNotice)

    const big = 'z'.repeat(60 * 1024)
    const base = instructions(paths, 'Loaded AGENTS.md, /etc/CLAUDE.md', big)
    const secondHeader = 'Instructions from: /etc/CLAUDE.md\n'
    const cases: Array<[string, unknown]> = [
      ['empty single block', instructions(single, 'Loaded AGENTS.md', '')],
      [
        'empty second block',
        {
          ...base,
          text: `Instructions from: /lab/work/AGENTS.md\n${big}\n\n${secondHeader}`,
        },
      ],
      [
        'extra header inside body',
        instructions(single, 'Loaded AGENTS.md', `${big}\nInstructions from: /etc/CLAUDE.md\nmore`),
      ],
      [
        'extra block header inside body',
        instructions(single, 'Loaded AGENTS.md', `${big}\n\n${secondHeader}more`),
      ],
      [
        'embedded receipt',
        instructions(single, 'Loaded AGENTS.md', `${big}${JSON.parse(delivery('c')).text}`),
      ],
      ['NUL in body', instructions(single, 'Loaded AGENTS.md', `${big}\0`)],
      [
        'missing second block',
        {
          ...base,
          text: `Instructions from: /lab/work/AGENTS.md\n${big}`,
        },
      ],
      [
        'extra block beyond paths',
        {
          ...instructions(single, 'Loaded AGENTS.md', big),
          text: `Instructions from: /lab/work/AGENTS.md\n${big}\n\n${secondHeader}${big}`,
        },
      ],
      [
        'single newline boundary',
        {
          ...base,
          text: `Instructions from: /lab/work/AGENTS.md\n${big}\n${secondHeader}${big}`,
        },
      ],
      [
        'spaced boundary',
        {
          ...base,
          text: `Instructions from: /lab/work/AGENTS.md\n${big}\n\n  ${secondHeader}${big}`,
        },
      ],
      [
        'truncated second header',
        {
          ...base,
          text: `Instructions from: /lab/work/AGENTS.md\n${big}\n\nInstructions from: /etc/CLAUDE`,
        },
      ],
      [
        'wrong second header path',
        {
          ...base,
          text: `Instructions from: /lab/work/AGENTS.md\n${big}\n\nInstructions from: /etc/other.md\n${big}`,
        },
      ],
    ]
    for (const [name, data] of cases) expectDelivered(db, name, data, holdNotice)
  } finally {
    db.close()
  }
})

test('nudge template matches both variants and parent prefix only', () => {
  const db = fixture()
  try {
    renameParent(db, NUDGE_PARENT)
    for (const [i, text] of [NUDGE_READONLY, NUDGE_EDITS].entries()) {
      expectDelivered(
        db,
        `variant ${i}`,
        { time: { created: 310 }, text, description: 'self-improving-skills nudge' },
        candidateFailure,
        NUDGE_PARENT,
      )
    }
    const wrongParent = NUDGE_READONLY.replace('ses_12345678', 'ses_ffffffff')
    const cases: Array<[string, unknown]> = [
      [
        'wrong parent prefix',
        {
          time: { created: 310 },
          text: wrongParent,
          description: 'self-improving-skills nudge',
        },
      ],
      ['wrong description', { time: { created: 310 }, text: NUDGE_READONLY, description: 'nudge' }],
      [
        'extra metadata',
        {
          time: { created: 310 },
          text: NUDGE_READONLY,
          description: 'self-improving-skills nudge',
          metadata: {},
        },
      ],
      [
        'changed suffix',
        {
          time: { created: 310 },
          text: NUDGE_READONLY + '!',
          description: 'self-improving-skills nudge',
        },
      ],
      [
        'non-decimal count',
        {
          time: { created: 310 },
          text: NUDGE_READONLY.replace('7회', 'seven회'),
          description: 'self-improving-skills nudge',
        },
      ],
      ['missing time', { text: NUDGE_READONLY, description: 'self-improving-skills nudge' }],
    ]
    for (const [name, data] of cases) expectDelivered(db, name, data, holdNotice, NUDGE_PARENT)
  } finally {
    db.close()
  }
})

test('magic context reminder requires the exact hint-free three-line template', () => {
  const db = fixture()
  try {
    for (const [outputs, tokens] of [
      [17, 23],
      [3, 9],
    ])
      expectDelivered(
        db,
        `${outputs}/${tokens}`,
        { time: { created: 310 }, text: magicReminder(outputs, tokens) },
        candidateFailure,
      )
    const base = magicReminder(17, 23)
    const cases: Array<[string, unknown]> = [
      [
        'with hint line',
        {
          time: { created: 310 },
          text: base.replace('</system-reminder>', 'oldest reclaimable: read.\n</system-reminder>'),
        },
      ],
      ['extra description', { time: { created: 310 }, text: base, description: 'reminder' }],
      ['extra metadata', { time: { created: 310 }, text: base, metadata: { notice: 'restart' } }],
      ['changed suffix', { time: { created: 310 }, text: base.replace('task.', 'task now.') }],
      ['extra content', { time: { created: 310 }, text: base + '\nmore' }],
      ['missing time', { text: base }],
    ]
    for (const [name, data] of cases) expectDelivered(db, name, data, holdNotice)
  } finally {
    db.close()
  }
})

test('arbitrary, null and malformed delivered synthetic data is never skipped', () => {
  const db = fixture()
  try {
    for (const data of ['null', '[]', '{}', '{"metadata":null}', '{"text":"hello"}', '{'])
      expectDelivered(db, data, data, holdNotice)
  } finally {
    db.close()
  }
})

test('non-subagent conflicts and padded sources veto instead of being skipped', () => {
  const db = fixture()
  try {
    const sibling = JSON.parse(delivery('c'))
    sibling.metadata.childID = 'sibling'
    const headerOnly = JSON.parse(delivery('c'))
    headerOnly.metadata = { source: 'other' }
    const delivered: Array<[string, unknown]> = [
      ['source other with childID', { metadata: { source: 'other', childID: 'c' }, text: 'hello' }],
      ['shell with childID', { metadata: { source: 'shell', childID: 'c' }, text: 'hello' }],
      [
        'padded subagent',
        { ...JSON.parse(delivery('c')), metadata: { source: 'subagent ', childID: 'c', state: 'error' } },
      ],
      ['metadata childID sibling with header c', sibling],
      ['other source with subagent header only', headerOnly],
    ]
    for (const [name, data] of delivered) expectDelivered(db, name, data, holdNotice)
    // Unrelated source-present synthetic stays compatible and is ignored.
    expectDelivered(
      db,
      'compatible shell',
      { metadata: { source: 'shell' }, text: 'The following shell command was executed by the user:' },
      candidateFailure,
    )

    for (const payload of [
      '{}',
      '{',
      'null',
      '{"metadata":{"childID":"c"}}',
      JSON.stringify({ metadata: { source: 'other', childID: 'c' }, text: 'hello' }),
      JSON.stringify({ metadata: { source: 'subagent ', childID: 'c' }, text: 'hello' }),
      JSON.stringify({ metadata: { source: 'subagent' }, text: 'hello' }),
      JSON.stringify(sibling),
      JSON.stringify(headerOnly),
      JSON.stringify(restart(310)),
    ])
      expectInbox(db, payload, payload, holdBusy)
    expectInbox(
      db,
      'compatible shell',
      JSON.stringify({ metadata: { source: 'shell' }, text: 'hello' }),
      candidateFailure,
    )
  } finally {
    db.close()
  }
})

test('skips do not cover repeated terminal outcomes and success keeps its deadline', () => {
  const db = fixture()
  try {
    db.run("update session_v2 set idle_outcome='succeeded' where id='c'")
    db.run("update session_message set data=? where session_id='c'", [
      JSON.stringify({ outcome: 'succeeded' }),
    ])
    db.run("update session_message set data=? where session_id='p'", [delivery('c', 'completed')])
    add(db, 2, 310, restart(310))
    expect(read(db, 350)).toMatchObject({
      decision: 'wait',
      reason: 'success',
      dueAt: 3_600_300,
    })
    expect(read(db, 3_600_299)?.decision).toBe('wait')
    expect(read(db, 3_600_300)).toMatchObject({ decision: 'candidate', reason: 'success' })

    // A second idle outcome needs a second matching report; a skipped template is not one.
    db.run("insert into session_message values('c',0,'idle',80,?)", [
      JSON.stringify({ outcome: 'succeeded' }),
    ])
    expect(read(db, 3_600_300)).toMatchObject(holdNotice)
    add(db, 3, 320, restart(320))
    expect(read(db, 3_600_300)).toMatchObject(holdNotice)
  } finally {
    db.close()
  }
})
