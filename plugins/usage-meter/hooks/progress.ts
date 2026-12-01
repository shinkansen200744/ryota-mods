// いまの進捗（ステータス行の右側に出す 1 行）の純粋ロジック。claude-code には依存しない
import type { UsageProgress } from '../types'

// 全角を 2 列として数える
export const charWidth = (ch: string) => ((ch.codePointAt(0) ?? 0) >= 0x2e80 ? 2 : 1)

// 表示幅（全角 2 列）
export const colWidth = (text: string) => {
  let w = 0
  for (const ch of text) w += charWidth(ch)
  return w
}

const PHASES: [string, string[]][] = [
  ['調査', ['Read', 'Grep', 'Glob', 'ToolSearch', 'LS', 'NotebookRead', 'ListAgents', 'ReadMcpResourceTool', 'ReadMcpResourceDirTool', 'ListMcpResourcesTool', 'TaskGet', 'TaskList']],
  ['編集', ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']],
  ['実行', ['Bash', 'PowerShell', 'BashOutput', 'KillShell', 'Monitor']],
  ['依頼', ['Agent', 'Task', 'SendMessage']],
  ['Web', ['WebSearch', 'WebFetch']],
  ['質問', ['AskUserQuestion']],
  ['計画', ['EnterPlanMode', 'ExitPlanMode', 'TodoWrite', 'TaskCreate', 'TaskUpdate']],
]

export function phaseOf(tool: string): string {
  for (const [label, tools] of PHASES) if (tools.includes(tool)) return label
  if (tool.startsWith('mcp__')) return '連携'
  return 'その他'
}

export const startTurn = (now: number): UsageProgress => ({
  state: 'running',
  trail: [],
  startedAt: now,
})

export function noteTool(p: UsageProgress, tool: string, now: number): UsageProgress {
  const base = p.state === 'running' ? p : startTurn(now)
  const label = phaseOf(tool)
  const has = base.trail.some(t => t.label === label)
  const trail = has
    ? base.trail.map(t => (t.label === label ? { ...t, count: t.count + 1 } : t))
    : [...base.trail, { label, count: 1 }]
  return { ...base, trail, current: label }
}

export function finishTurn(
  p: UsageProgress,
  reason: 'answer' | 'aborted' | 'refusal' | 'error',
  durationMs: number,
): UsageProgress {
  const { waiting: _w, ...rest } = p
  const state = reason === 'answer' ? 'done' : reason === 'aborted' ? 'aborted' : 'error'
  return { ...rest, state, durationMs }
}

export function setWaiting(p: UsageProgress, waitingFor: string | undefined): UsageProgress {
  if (waitingFor === undefined) {
    const { waiting: _w, ...rest } = p
    return rest
  }
  const waiting =
    waitingFor === 'permission prompt' || waitingFor === 'sandbox request' ? '許可待ち' : '入力待ち'
  return { ...p, waiting }
}

export type ProgressDot = { status: string; color?: string }
export type Seg = { text: string; tone: 'dim' | 'now' | 'ok' | 'bad'; color?: string }

export const plainText = (segs: Seg[]) => segs.map(s => s.text).join('')

const FINAL = ['completed', 'failed', 'killed']
const MAX_DOTS = 12
const SEP = ' › '

// 時間の書式（register.tsx の durationText と同じ）
const durationText = (ms: number) => {
  const s = Math.round(ms / 1000)
  return s < 60 ? `${s}秒` : `${Math.floor(s / 60)}分${String(s % 60).padStart(2, '0')}秒`
}

function dotSegs(dots: ProgressDot[], isBlinkOn: boolean): Seg[] {
  if (dots.length === 0) return []
  const out: Seg[] = [{ text: 'サブ ', tone: 'dim' }]
  for (const d of dots.slice(0, MAX_DOTS)) {
    if (d.status === 'completed') out.push({ text: '✓', tone: 'ok' })
    else if (d.status === 'failed' || d.status === 'killed') out.push({ text: '✗', tone: 'bad' })
    else {
      out.push({
        text: isBlinkOn ? '●' : '○',
        tone: 'now',
        ...(d.color ? { color: d.color } : {}),
      })
    }
  }
  if (dots.length > MAX_DOTS) out.push({ text: `+${dots.length - MAX_DOTS}`, tone: 'dim' })
  const done = dots.filter(d => d.status === 'completed').length
  out.push({ text: ` ${done}/${dots.length}`, tone: 'dim' })
  return out
}

// 工程の並び。items は先頭から順に「通った工程」…最後が「いまの項目」
type Item = { label: string; count?: number; tone: Seg['tone']; mark?: string }

function itemsOf(p: UsageProgress, hasRunningDot: boolean, isBlinkOn: boolean): Item[] {
  const dot = isBlinkOn ? '●' : '○'
  if (p.state === 'none') return []
  const past: Item[] = p.trail.map(t => ({ label: t.label, count: t.count, tone: 'dim' }))
  if (p.state === 'running') {
    if (p.waiting !== undefined) return [...past, { label: p.waiting, tone: 'now', mark: dot }]
    if (p.trail.length === 0) return [{ label: '考え中', tone: 'now', mark: dot }]
    const cur = p.current ?? p.trail[p.trail.length - 1]!.label
    return p.trail.map(t =>
      t.label === cur
        ? { label: t.label, count: t.count, tone: 'now', mark: dot }
        : { label: t.label, count: t.count, tone: 'dim' },
    )
  }
  if (p.waiting !== undefined) return [...past, { label: p.waiting, tone: 'now', mark: dot }]
  if (p.state === 'done') {
    if (hasRunningDot) return [...past, { label: 'サブ待ち', tone: 'now', mark: dot }]
    const time = p.durationMs !== undefined ? ` ${durationText(p.durationMs)}` : ''
    return [...past, { label: `完了${time}`, tone: 'ok', mark: '✓' }]
  }
  if (p.state === 'aborted') return [...past, { label: '中断', tone: 'dim', mark: '■' }]
  return [...past, { label: 'エラー', tone: 'bad', mark: '✗' }]
}

function itemSegs(items: Item[], withCount: boolean, folded: boolean): Seg[] {
  const out: Seg[] = []
  if (folded) out.push({ text: `…${SEP}`, tone: 'dim' })
  items.forEach((it, i) => {
    if (i > 0) out.push({ text: SEP, tone: 'dim' })
    const body = `${it.mark ? `${it.mark} ` : ''}${it.label}`
    const cnt = withCount && it.count !== undefined ? ` ${it.count}` : ''
    out.push({ text: body + cnt, tone: it.tone })
  })
  return out
}

export function segments(
  p: UsageProgress,
  dots: ProgressDot[],
  isBlinkOn: boolean,
  budget: number,
): Seg[] {
  if (budget < 8) return []
  const hasRunningDot = dots.some(d => !FINAL.includes(d.status))
  const items = itemsOf(p, hasRunningDot, isBlinkOn)
  const dseg = dotSegs(dots, isBlinkOn)
  const build = (its: Item[], withCount: boolean, folded: boolean, withDots: boolean): Seg[] => {
    const main = itemSegs(its, withCount, folded)
    if (!withDots || dseg.length === 0) return main
    return main.length > 0 ? [...main, { text: '  ', tone: 'dim' }, ...dseg] : dseg
  }
  const fits = (s: Seg[]) => colWidth(plainText(s)) <= budget

  // 1. 全部
  let segs = build(items, true, false, true)
  if (fits(segs)) return segs
  // 2. 古い工程から落として先頭に「… › 」
  for (let k = 1; k < items.length; k++) {
    segs = build(items.slice(k), true, true, true)
    if (fits(segs)) return segs
  }
  // 3. 工程の回数を外す
  for (let k = 0; k < items.length; k++) {
    segs = build(items.slice(k), false, k > 0, true)
    if (fits(segs)) return segs
  }
  // 4. サブエージェントの印を外す
  for (let k = 0; k < items.length; k++) {
    segs = build(items.slice(k), false, k > 0, false)
    if (fits(segs)) return segs
  }
  // 5. いまの項目だけ
  segs = build(items.slice(-1), false, false, false)
  if (fits(segs)) return segs
  // 項目が無い（none）でサブの印だけが長い場合も含め、収まらなければ空
  return []
}
