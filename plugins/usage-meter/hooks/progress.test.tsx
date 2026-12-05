import { expect, mock, test } from 'claude-code/testing'
import {
  colWidth,
  etaText,
  finishTurn,
  noteTool,
  phaseOf,
  plainText,
  segments,
  setWaiting,
  startTurn,
} from './progress'

const NOW = 1_700_000_000_000

test('進捗: ツール名から工程が決まる', async () => {
  expect(phaseOf('Read')).toBe('調査')
  expect(phaseOf('Edit')).toBe('編集')
  expect(phaseOf('Bash')).toBe('実行')
  expect(phaseOf('Agent')).toBe('依頼')
  expect(phaseOf('mcp__x__y')).toBe('連携')
  expect(phaseOf('Nazo')).toBe('その他')
})

test('進捗: 同じ工程は回数が増え、別の工程は末尾に足されて今の工程が移る', async () => {
  let p = noteTool({ state: 'none', trail: [] }, 'Read', NOW)
  expect(p.state).toBe('running')
  p = noteTool(p, 'Grep', NOW)
  p = noteTool(p, 'Edit', NOW)
  p = noteTool(p, 'Read', NOW)
  expect(p.trail).toEqual([
    { label: '調査', count: 3 },
    { label: '編集', count: 1 },
  ])
  expect(p.current).toBe('調査')
})

test('進捗: ターンの終わり方', async () => {
  const p = startTurn(NOW)
  expect(finishTurn(p, 'answer', 1).state).toBe('done')
  expect(finishTurn(p, 'aborted', 1).state).toBe('aborted')
  expect(finishTurn(p, 'error', 1).state).toBe('error')
  expect(finishTurn(setWaiting(p, 'permission prompt'), 'answer', 1).waiting).toBeUndefined()
})

const run = () => {
  let p = startTurn(NOW)
  for (let i = 0; i < 12; i++) p = noteTool(p, 'Read', NOW)
  for (let i = 0; i < 3; i++) p = noteTool(p, 'Edit', NOW)
  for (let i = 0; i < 2; i++) p = noteTool(p, 'Bash', NOW)
  return p
}
const text = (...a: Parameters<typeof segments>) => plainText(segments(...a))

test('進捗: 表示の文字列', async () => {
  const p = run()
  expect(text(p, [], true, 80)).toBe('考え中 › 調査 12 › 編集 3 › ● 実行 2 › 依頼')
  expect(text(p, [], false, 80)).toBe('考え中 › 調査 12 › 編集 3 › ○ 実行 2 › 依頼')
  expect(text(startTurn(NOW), [], true, 80)).toBe('● 考え中 › 調査 › 編集 › 実行 › 依頼')
  expect(text(setWaiting(p, 'permission prompt'), [], true, 80)).toBe(
    '考え中 › 調査 12 › 編集 3 › 実行 2 › 依頼 › ● 許可待ち',
  )
  expect(text(setWaiting(p, 'dialog open'), [], true, 80)).toMatch(/● 入力待ち$/)
  expect(text(finishTurn(p, 'answer', 83_000), [], true, 80)).toBe(
    '考え中 › 調査 12 › 編集 3 › 実行 2 › 依頼 › ✓ 完了 1分23秒',
  )
  expect(text(finishTurn(p, 'aborted', 1), [], true, 80)).toMatch(/■ 中断$/)
  expect(text(finishTurn(p, 'error', 1), [], true, 80)).toMatch(/✗ エラー$/)
  expect(text({ state: 'none', trail: [] }, [], true, 80)).toBe('考え中 › 調査 › 編集 › 実行 › 依頼')
})

test('進捗: サブエージェントの印と、サブ待ち', async () => {
  const dots = [{ status: 'completed' }, { status: 'running' }, { status: 'running' }]
  const p = finishTurn(noteTool(startTurn(NOW), 'Agent', NOW), 'answer', 5000)
  expect(text(p, dots, true, 80)).toBe('考え中 › 調査 › 編集 › 実行 › 依頼 1 › ● サブ待ち  サブ ✓●● 1/3')
  expect(text(p, dots, false, 80)).toBe('考え中 › 調査 › 編集 › 実行 › 依頼 1 › ○ サブ待ち  サブ ✓○○ 1/3')
  expect(text({ state: 'none', trail: [] }, dots, true, 80)).toBe('考え中 › 調査 › 編集 › 実行 › 依頼  サブ ✓●● 1/3')
  const many = Array.from({ length: 15 }, () => ({ status: 'failed' }))
  expect(text({ state: 'none', trail: [] }, many, true, 80)).toMatch(/サブ ✗{12}\+3 0\/15$/)
})

test('進捗: 幅に必ず収まり、古い工程から畳まれる', async () => {
  const p = run()
  const dots = [{ status: 'running' }]
  for (let budget = 0; budget <= 60; budget++) {
    const t = text(p, dots, true, budget)
    expect(colWidth(t) <= budget).toBe(true)
    if (budget < 8) expect(t).toBe('')
  }
  expect(text(p, [], true, 22)).toBe('… › ● 実行 2 › 依頼')
  expect(text(noteTool(p, 'Read', NOW), [], true, 12)).toMatch(/● 調査/)
  expect(text(p, [], true, 10)).toMatch(/● 実行/)
})

const LINE = {
  plugin: 'usage-meter',
  component: 'StatusLine',
  surface: 'terminal',
  props: { text: null, isManaged: false, isWorking: true, maxRows: 1, columns: 120 },
} as const

test('進捗: 端末のステータス行に今の工程が出る', async ($, on) => {
  mock.clock(on, { now: NOW })
  mock.store(on)
  const pins: (string | undefined)[] = []
  on('ui.status', (_$, e) => {
    pins.push((e as { text?: string }).text)
    return { value: undefined }
  })
  on('agent.list', () => ({ value: [] }))
  on('turn.start', () => ({ turnId: 't' }))
  on('tool.call', () => ({ result: 'ok' }) as never)
  await $.turn.start({ text: 'やって', turnId: 't' } as never)
  await $.tool.call({ tool: 'Read', input: {} } as never)
  await $.tool.call({ tool: 'Edit', input: {} } as never)
  // 端末が描く前はピン留めの行に足される
  expect(pins[pins.length - 1]).toMatch(/調査 1 › ● 編集 1/)

  const ui = await $.ui.mount(LINE as never)
  expect(await ui.find({ type: 'Text', text: /● 編集 1/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /調査 1/ })).toBeDefined()
  // 自分で描けたら、次の出来事でピン留めを外す（二重に出さない）
  await $.tool.call({ tool: 'Bash', input: {} } as never)
  expect(pins[pins.length - 1]).toBeUndefined()
  await ui.unmount()
})

test('進捗: 本人の statusLine コマンドがあるときは自分の行を描かない', async ($, on) => {
  mock.clock(on, { now: NOW })
  mock.store(on)
  on('ui.status', () => ({ value: undefined }))
  on('agent.list', () => ({ value: [] }))
  on('turn.start', () => ({ turnId: 't' }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  await $.turn.start({ text: 'やって', turnId: 't' } as never)
  const ui = await $.ui.mount({ ...LINE, props: { ...LINE.props, text: 'x' } } as never)
  expect(await ui.find({ type: 'Text', text: /engine/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /考え中/ })).toBeUndefined()
  await ui.unmount()
})

const iso = (ms: number) => new Date(ms).toISOString()

test('目安: 出す条件と文字', async () => {
  const eta = { minutes: 10, step: 2, steps: 3, setAt: iso(NOW) }
  // 未設定・開始前
  expect(etaText(undefined, NOW, NOW)).toBeUndefined()
  expect(etaText(eta, undefined, NOW)).toBeUndefined()
  // 前のターンのもの（ターン開始より 5 秒以上前）
  expect(etaText(eta, NOW + 6000, NOW)).toBeUndefined()
  expect(etaText(eta, NOW + 4000, NOW)?.text).toBe('目安 残り約10分 2/3')
  // 3 時間より古い
  expect(etaText(eta, NOW, NOW + 3 * 3_600_000 + 1)).toBeUndefined()
  // 残りあり（切り上げ）
  expect(etaText(eta, NOW, NOW + 3 * 60_000 + 1000)?.text).toBe('目安 残り約7分 2/3')
  // step 無し
  expect(etaText({ minutes: 10, setAt: iso(NOW) }, NOW, NOW + 4 * 60_000)?.text).toBe('目安 残り約6分')
  // まもなく
  expect(etaText(eta, NOW, NOW + 9.5 * 60_000)?.text).toBe('目安 まもなく')
  // 超過
  const over = etaText(eta, NOW, NOW + 12 * 60_000)
  expect(over?.text).toBe('目安超過 +2分')
  expect(over?.tone).toBe('bad')
  // 不正
  expect(etaText({ minutes: -1, setAt: iso(NOW) }, NOW, NOW)).toBeUndefined()
  expect(etaText({ minutes: 5, setAt: 'x' }, NOW, NOW)).toBeUndefined()
})

test('目安: 進捗の先頭に付き、狭くても最後まで残る', async () => {
  const eta = etaText({ minutes: 10, step: 2, steps: 3, setAt: iso(NOW) }, NOW, NOW + 4 * 60_000)
  const p = run()
  expect(text(p, [], true, 100, eta)).toBe('目安 残り約6分 2/3  考え中 › 調査 12 › 編集 3 › ● 実行 2 › 依頼')
  const narrow = text(p, [], true, 28, eta)
  expect(narrow).toContain('目安 残り約6分 2/3')
  expect(narrow).toContain('実行')
  const tiny = text(p, [], true, 16, eta)
  expect(tiny).toBe('残り6分  ● 実行')
})
