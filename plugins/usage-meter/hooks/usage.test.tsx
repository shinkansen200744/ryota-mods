import { expect, mock, test } from 'claude-code/testing'
import { isNewWindow, judgeStop, nextStopPct, stopMessage } from './autostop'

const PANE = {
  plugin: 'usage-meter',
  component: 'Pane',
  requestId: 'usage-meter',
  props: {
    title: '使用量',
    isFocused: false,
    bodyColumns: 30,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

test('データが無ければ案内を出す', async ($, on) => {
  mock.clock(on, { now: 1_700_000_000_000 })
  mock.store(on)
  on('agent.list', () => ({ value: [] }))
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(
    await ui.find({ type: 'Text', text: /まだ使用量のデータがありません/ }),
  ).toBeDefined()
  await ui.unmount()
})

test('保存済みの使用量とリセットまでの時間を描く', async ($, on) => {
  mock.clock(on, { now: 1_700_000_000_000 })
  mock.store(on)
  const at = new Date(1_700_000_000_000 + 2 * 3_600_000).toISOString()
  on('ui.status', () => ({ value: undefined }))
  on('session.measure', () => ({ changed: [] }))
  await $.session.measure({
    rateLimits: [{ kind: 'five_hour', percentUsed: 42, resetsAt: at }],
  } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /42%/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /リセット/ })).toBeDefined()
  await ui.unmount()
})

test('96% で toast を出し、モデルへの注意書きを足す', async ($, on) => {
  mock.clock(on, { now: 1_700_000_000_000 })
  mock.store(on)
  const toasts: string[] = []
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.status', () => ({ value: undefined }))
  on('session.measure', () => ({ changed: [] }))
  on('prompt.compose', () => ({ sections: [] }))
  const at = new Date(1_700_000_000_000 + 3_600_000).toISOString()
  const rateLimits = [{ kind: 'five_hour', percentUsed: 96, resetsAt: at }]

  await $.session.measure({ rateLimits } as never)
  await $.session.measure({ rateLimits } as never)
  expect(toasts.length).toBe(1)
  expect(toasts[0]).toMatch(/95%/)

  const out = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: [], tools: [], outputStyle: null, traits: [] } as never)
  const warning = out.sections.find(s => s.id === 'usage-meter:warning')
  expect(warning).toBeDefined()
  // リセット(JST 11/15 8:13)の 2 分後に再開を予約させる（水曜）
  expect(warning?.text).toContain('`15 8 15 11 *`')
  expect(warning?.text).toContain('11/15 (水) 8:15')
})

test('サブエージェントの一覧に description と実行中が出る', async ($, on) => {
  mock.clock(on, { now: 1_700_000_000_000 })
  mock.store(on)
  on('agent.list', () => ({
    value: [
      { id: 'a1', description: '調査タスク', type: 'Explore', status: 'running' },
    ],
  }))
  on('turn.complete', () => ({ text: '' }))
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /調査タスク/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /実行中/ })).toBeDefined()
  await ui.unmount()
})

test('サブエージェントが完了すると toast を出す', async ($, on) => {
  mock.clock(on, { now: 1_700_000_000_000 })
  mock.store(on)
  const toasts: string[] = []
  let status: 'running' | 'completed' = 'running'
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.notify', () => ({ value: {} as never }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '' } as never }))
  on('agent.list', () => ({
    value: [{ id: 'a1', description: '調査タスク', type: 'Explore', status }],
  }))
  on('turn.complete', () => ({ text: '' }))
  const done = {
    answer: '',
    durationMs: 1,
    isAborted: false,
    turnId: 't',
    reason: 'answer',
  } as never
  await $.turn.complete(done)
  status = 'completed'
  await $.turn.complete(done)
  await $.turn.complete(done)
  expect(toasts.length).toBe(1)
  expect(toasts[0]).toMatch(/サブエージェント完了: 調査タスク/)
})

test('spawn の model が保存され、実行中は 1 行で出る', async ($, on) => {
  mock.clock(on, { now: 1_700_000_000_000 })
  mock.store(on)
  on('agent.list', () => ({
    value: [{ id: 'a1', description: '調査タスク', type: 'Explore', status: 'running' }],
  }))
  on('agent.spawn', () => ({ agentId: 'a1', model: 'claude-sonnet-5-5' }) as never)
  await $.agent.spawn({ description: '調査タスク', prompt: 'p' } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /調査タスク/ })).toBeDefined()
  await ui.unmount()
})

test('モデル色の凡例が出る', async ($, on) => {
  mock.clock(on, { now: 1_700_000_000_000 })
  mock.store(on)
  on('agent.list', () => ({ value: [] }))
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  for (const n of ['Opus', 'Sonnet', 'Haiku', 'Fable']) {
    expect(await ui.find({ type: 'Text', text: n })).toBeDefined()
  }
  await ui.unmount()
})

// --- 自動ストップ ---
const NOW = 1_700_000_000_000
const past = new Date(NOW - 3_600_000).toISOString()
const future = new Date(NOW + 3_600_000).toISOString()
const future2 = new Date(NOW + 6 * 3_600_000).toISOString()
const mine = (five: number, week = 10, r5 = future) => [
  { kind: 'five_hour', percentUsed: five, resetsAt: r5 },
  { kind: 'seven_day', percentUsed: week, resetsAt: future },
]

test('自動ストップ: 5h 95 ちょうどで止め、94.9 では止めない', async () => {
  expect(judgeStop(mine(95), NOW)).toMatchObject({ five: 95, key: future })
  expect(judgeStop(mine(94.9), NOW)).toBeUndefined()
  // 週間 100% でも 5h が低ければ止めない
  expect(judgeStop(mine(50, 100), NOW)).toBeUndefined()
})

test('自動ストップ: リセット済みの 5h は 0 扱い', async () => {
  expect(judgeStop(mine(99, 10, past), NOW)).toBeUndefined()
  expect(judgeStop([], NOW)).toBeUndefined()
})

test('自動ストップ: 文面', async () => {
  expect(stopMessage(judgeStop(mine(97), NOW)!)).toBe('いったんストップ（5時間 97% に到達）')
})

test('自動ストップ: 同じ枠では 2 回止めず、枠が変われば再び止める', async () => {
  const a = judgeStop(mine(96), NOW)!
  expect(isNewWindow(a, undefined)).toBe(true)
  expect(isNewWindow(a, a.key)).toBe(false)
  const next = judgeStop(mine(96, 10, future2), NOW)!
  expect(isNewWindow(next, a.key)).toBe(true)
})

test('自動ストップ: しきい値 97 では 96% で止めず 97% で止める', async () => {
  expect(judgeStop(mine(96), NOW, 97)).toBeUndefined()
  expect(judgeStop(mine(96.9), NOW, 97)).toBeUndefined()
  expect(judgeStop(mine(97), NOW, 97)).toMatchObject({ five: 97, pct: 97 })
  // 既定は 95
  expect(judgeStop(mine(95), NOW)).toMatchObject({ pct: 95 })
})

test('自動ストップ: 95 で止めた後 97 に上げたら 97 到達で再度止める', async () => {
  const a = judgeStop(mine(95), NOW, 95)!
  expect(isNewWindow(a, a.key, a.pct)).toBe(false)
  const b = judgeStop(mine(97), NOW, 97)!
  expect(isNewWindow(b, a.key, a.pct)).toBe(true)
  // 97 で止めた後に 95 へ下げても、同じ枠では止め直さない
  const c = judgeStop(mine(97), NOW, 95)!
  expect(isNewWindow(c, b.key, b.pct)).toBe(false)
})

test('自動ストップ: しきい値ボタンは 95 ↔ 97', async () => {
  expect(nextStopPct(95)).toBe(97)
  expect(nextStopPct(97)).toBe(95)
})

test('自動ストップ: 5h 97% の最初のツール呼び出しを止め、同じ枠では 2 回目は通す', async ($, on) => {
  mock.clock(on, { now: NOW })
  mock.store(on)
  on('ui.toast', () => ({ value: undefined }))
  on('ui.notify', () => ({ value: {} as never }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '' } as never }))
  on('ui.status', () => ({ value: undefined }))
  on('agent.list', () => ({ value: [] }))
  on('session.measure', () => ({ changed: [] }))
  on('tool.call', () => ({ result: 'ok' }) as never)
  await $.session.measure({ rateLimits: mine(97) } as never)
  const call = { tool: 'Bash', input: { command: 'ls' } } as never
  expect('deny' in (await $.tool.call(call))).toBe(true)
  expect('deny' in (await $.tool.call(call))).toBe(false)
})

test('Fable 枠は 0% の間は出さず、使ってから出す', async ($, on) => {
  mock.clock(on, { now: 1_700_000_000_000 })
  mock.store(on)
  const at = new Date(1_700_000_000_000 + 2 * 3_600_000).toISOString()
  const status: (string | undefined)[] = []
  on('ui.status', (_$, e) => {
    status.push((e as { text?: string }).text)
    return { value: undefined }
  })
  on('session.measure', () => ({ changed: [] }))
  await $.session.measure({
    rateLimits: [
      { kind: 'five_hour', percentUsed: 42, resetsAt: at },
      { kind: 'seven_day_fable', percentUsed: 0, resetsAt: at },
    ],
  } as never)
  let ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Fable枠/ })).toBeUndefined()
  await ui.unmount()

  await $.session.measure({
    rateLimits: [
      { kind: 'five_hour', percentUsed: 42, resetsAt: at },
      { kind: 'seven_day_fable', percentUsed: 13, resetsAt: at },
    ],
  } as never)
  ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Fable枠（週間）/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /13%/ })).toBeDefined()
  await ui.unmount()
})
