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
export type Seg = { text: string; tone: 'dim' | 'plain' | 'now' | 'ok' | 'bad'; color?: string }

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

// いつも出しておく工程（この順）。ほかの工程は使ったときだけ後ろに足す
export const STEPS = ['考え中', '調査', '編集', '実行', '依頼']

function itemsOf(p: UsageProgress, hasRunningDot: boolean, isBlinkOn: boolean): Item[] {
  const dot = isBlinkOn ? '●' : '○'
  const isRunning = p.state === 'running'
  const isThinking = isRunning && p.trail.length === 0
  const cur =
    isRunning && p.waiting === undefined
      ? isThinking
        ? '考え中'
        : (p.current ?? p.trail[p.trail.length - 1]!.label)
      : undefined
  const extra = p.trail.map(t => t.label).filter(l => !STEPS.includes(l))
  // 通った工程はふつうの濃さ＋回数、まだの工程は薄く、いまの工程は点滅
  const steps: Item[] = [...STEPS, ...extra].map(label => {
    const t = p.trail.find(x => x.label === label)
    const visited = t !== undefined || (label === '考え中' && p.state !== 'none')
    const base: Item = { label, tone: visited ? 'plain' : 'dim' }
    if (t) base.count = t.count
    return label === cur ? { ...base, tone: 'now', mark: dot } : base
  })
  if (p.waiting !== undefined) return [...steps, { label: p.waiting, tone: 'now', mark: dot }]
  if (p.state === 'none' || isRunning) return steps
  if (p.state === 'done') {
    if (hasRunningDot) return [...steps, { label: 'サブ待ち', tone: 'now', mark: dot }]
    const time = p.durationMs !== undefined ? ` ${durationText(p.durationMs)}` : ''
    return [...steps, { label: `完了${time}`, tone: 'ok', mark: '✓' }]
  }
  if (p.state === 'aborted') return [...steps, { label: '中断', tone: 'dim', mark: '■' }]
  return [...steps, { label: 'エラー', tone: 'bad', mark: '✗' }]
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

// 作業の目安時間（~/.claude/usage-meter-eta.json の中身）
export type EtaFile = { minutes?: number; step?: number; steps?: number; setAt?: string }
export type Eta = { text: string; short: string; tone: 'plain' | 'bad' }

const ETA_MAX_AGE_MS = 3 * 3_600_000
const ETA_GRACE_MS = 5_000

// 残り時間の文字。出さない条件（未設定・前のターンのもの・古い）なら undefined
export function etaText(
  eta: EtaFile | undefined,
  turnStartedAt: number | undefined,
  now: number,
): Eta | undefined {
  if (!eta || turnStartedAt === undefined) return undefined
  const { minutes, step, steps, setAt } = eta
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) return undefined
  if (typeof setAt !== 'string') return undefined
  const t = Date.parse(setAt)
  if (Number.isNaN(t)) return undefined
  if (t < turnStartedAt - ETA_GRACE_MS || now - t > ETA_MAX_AGE_MS) return undefined
  const remainMs = minutes * 60_000 - (now - t)
  if (remainMs <= 0) {
    const over = Math.max(1, Math.floor(-remainMs / 60_000))
    return { text: `目安超過 +${over}分`, short: `超過+${over}分`, tone: 'bad' }
  }
  if (remainMs < 60_000) return { text: '目安 まもなく', short: 'まもなく', tone: 'plain' }
  const m = Math.ceil(remainMs / 60_000)
  const stepText =
    Number.isInteger(step) && Number.isInteger(steps) && steps! >= 1 && step! >= 0
      ? ` ${step}/${steps}`
      : ''
  return { text: `目安 残り約${m}分${stepText}`, short: `残り${m}分`, tone: 'plain' }
}

export function segments(
  p: UsageProgress,
  dots: ProgressDot[],
  isBlinkOn: boolean,
  budget: number,
  eta?: Eta,
): Seg[] {
  if (budget < 8) return []
  const hasRunningDot = dots.some(d => !FINAL.includes(d.status))
  const items = itemsOf(p, hasRunningDot, isBlinkOn)
  const dseg = dotSegs(dots, isBlinkOn)
  // 目安は先頭に付ける。幅が足りないときは最後まで残す（最悪は短縮形）
  let etaPre: Seg[] = eta ? [{ text: eta.text, tone: eta.tone }, { text: '  ', tone: 'dim' }] : []
  const build = (its: Item[], withCount: boolean, folded: boolean, withDots: boolean): Seg[] => {
    const main = itemSegs(its, withCount, folded)
    if (!withDots || dseg.length === 0) return [...etaPre, ...main]
    return [...etaPre, ...(main.length > 0 ? [...main, { text: '  ', tone: 'dim' as const }, ...dseg] : dseg)]
  }
  // 畳むときも「いまの工程」は必ず残す
  const hasNow = items.some(it => it.tone === 'now')
  const fits = (s: Seg[]) =>
    colWidth(plainText(s)) <= budget &&
    (!hasNow || s.some(x => x.tone === 'now' && x.text !== '●' && x.text !== '○'))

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
  segs = build([items.find(it => it.tone === 'now') ?? items[items.length - 1]!].filter(Boolean), false, false, false)
  if (fits(segs)) return segs
  // 6. 目安を短縮形にして、いまの項目だけ
  if (eta) {
    etaPre = [{ text: eta.short, tone: eta.tone }, { text: '  ', tone: 'dim' }]
    segs = build([items.find(it => it.tone === 'now') ?? items[items.length - 1]!].filter(Boolean), false, false, false)
    if (fits(segs)) return segs
    // 7. 目安だけ
    const only: Seg[] = [{ text: eta.short, tone: eta.tone }]
    if (!hasNow && colWidth(eta.short) <= budget) return only
  }
  // 項目が無い（none）でサブの印だけが長い場合も含め、収まらなければ空
  return []
}
