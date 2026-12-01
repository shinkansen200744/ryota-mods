import { expect, mock, test } from 'claude-code/testing'
import {
  colWidth,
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
  expect(text(p, [], true, 80)).toBe('調査 12 › 編集 3 › ● 実行 2')
  expect(text(p, [], false, 80)).toBe('調査 12 › 編集 3 › ○ 実行 2')
  expect(text(startTurn(NOW), [], true, 80)).toBe('● 考え中')
  expect(text(setWaiting(p, 'permission prompt'), [], true, 80)).toBe(
    '調査 12 › 編集 3 › 実行 2 › ● 許可待ち',
  )
  expect(text(setWaiting(p, 'dialog open'), [], true, 80)).toMatch(/● 入力待ち$/)
  expect(text(finishTurn(p, 'answer', 83_000), [], true, 80)).toBe(
    '調査 12 › 編集 3 › 実行 2 › ✓ 完了 1分23秒',
  )
  expect(text(finishTurn(p, 'aborted', 1), [], true, 80)).toMatch(/■ 中断$/)
  expect(text(finishTurn(p, 'error', 1), [], true, 80)).toMatch(/✗ エラー$/)
  expect(text({ state: 'none', trail: [] }, [], true, 80)).toBe('')
})

test('進捗: サブエージェントの印と、サブ待ち', async () => {
  const dots = [{ status: 'completed' }, { status: 'running' }, { status: 'running' }]
  const p = finishTurn(noteTool(startTurn(NOW), 'Agent', NOW), 'answer', 5000)
  expect(text(p, dots, true, 80)).toBe('依頼 1 › ● サブ待ち  サブ ✓●● 1/3')
  expect(text(p, dots, false, 80)).toBe('依頼 1 › ○ サブ待ち  サブ ✓○○ 1/3')
  expect(text({ state: 'none', trail: [] }, dots, true, 80)).toBe('サブ ✓●● 1/3')
  const many = Array.from({ length: 15 }, () => ({ status: 'failed' }))
  expect(text({ state: 'none', trail: [] }, many, true, 80)).toBe(`サブ ${'✗'.repeat(12)}+3 0/15`)
})

test('進捗: 幅に必ず収まり、古い工程から畳まれる', async () => {
  const p = run()
  const dots = [{ status: 'running' }]
  for (let budget = 0; budget <= 60; budget++) {
    const t = text(p, dots, true, budget)
    expect(colWidth(t) <= budget).toBe(true)
    if (budget < 8) expect(t).toBe('')
  }
  expect(text(p, [], true, 22)).toBe('… › 編集 3 › ● 実行 2')
  expect(text(p, [], true, 10)).toBe('… › ● 実行')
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
  expect(await ui.find({ type: 'Text', text: /編集 1/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /調査 1/ })).toBeDefined()
  // 自分で描けたらピン留めは外す（二重に出さない）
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
