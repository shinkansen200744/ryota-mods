import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { UsageAgent, UsageLimit, UsageProgress } from '../types'
import { isNewWindow, judgeStop, nextStopPct, STOP_FIVE_PCT, stopMessage } from './autostop'
import {
  charWidth,
  colWidth,
  finishTurn,
  noteTool,
  plainText,
  segments,
  setWaiting,
  startTurn,
} from './progress'
import { etaText } from './progress'
import type { EtaFile, ProgressDot } from './progress'

type Engine = EngineInterface

const PANE = 'usage-meter'
const TITLE = '使用量'
// 幅の希望（ドック時。最小 24）。既定は端末幅の最大45%
const PANE_COLUMNS = 30
// 枠線と左右の余白で 4 列使うので、バーは 26
const BAR_WIDTH = 26
const HOUR = 3_600_000
const LONG_TURN_MS = 30_000
const WINDOW_MS: Record<string, number> = {
  five_hour: 5 * HOUR,
  seven_day: 7 * 24 * HOUR,
}
const LABEL: Record<string, string> = {
  five_hour: '5時間枠',
  seven_day: '週間枠',
  spend_limit: '利用上限',
}
const ORDER = ['five_hour', 'seven_day', 'fable', 'spend_limit']

// Fable 専用の枠（kind に fable を含むもの。例: seven_day_fable）
const isFable = (kind: string) => kind.toLowerCase().includes('fable')
const isWeekKind = (kind: string) =>
  kind === 'seven_day' || (isFable(kind) && !kind.includes('five_hour'))
const labelOf = (kind: string) =>
  LABEL[kind] ?? (isFable(kind) ? (isWeekKind(kind) ? 'Fable枠（週間）' : 'Fable枠') : kind)
const windowOf = (kind: string): number | undefined =>
  WINDOW_MS[kind] ??
  (isFable(kind) ? (isWeekKind(kind) ? WINDOW_MS.seven_day : WINDOW_MS.five_hour) : undefined)
const orderOf = (kind: string) => {
  const i = ORDER.indexOf(isFable(kind) ? 'fable' : kind)
  return i < 0 ? 99 : i
}
// Fable 枠は Fable を使って数字が動いてから出す（0% の間は出さない）
const shown = (list: UsageLimit[]) =>
  list.filter(l => !isFable(l.kind) || l.percentUsed > 0)
const WARN_PCT = 95
const CLEAR_PCT = 90
const WATCHED = ['five_hour', 'seven_day']
const FINAL = ['completed', 'failed', 'killed']

// 形を変えたらタグも変える（古い保存値は initial として読まれる）。
const limits = atom({ plugin: 'usage-meter', key: 'limits' } as const, [], {
  shape: 'limits-1',
})
const nowAtom = atom({ plugin: 'usage-meter', key: 'now' } as const, 0, {
  shape: 'now-1',
})
const notified = atom({ plugin: 'usage-meter', key: 'notified' } as const, [], {
  shape: 'notified-1',
})
const agents = atom({ plugin: 'usage-meter', key: 'agents' } as const, [], {
  shape: 'agents-1',
})
const mainModel = atom({ plugin: 'usage-meter', key: 'mainModel' } as const, '', {
  shape: 'main-model-1',
})
const agentMeta = atom({ plugin: 'usage-meter', key: 'agentMeta' } as const, {}, {
  shape: 'agent-meta-1',
})
// 自動ストップの状態（枠ごとに 1 回だけ止める。lastKey は前回止めた 5h 枠の resetsAt）
const autoStop = atom({ plugin: 'usage-meter', key: 'autoStop' } as const, {}, {
  shape: 'auto-stop-3',
})
// 自動ストップのしきい値（95 か 97。パネルのボタンで切り替え）
const stopPct = atom({ plugin: 'usage-meter', key: 'stopPct' } as const, STOP_FIVE_PCT, {
  shape: 'stop-pct-1',
})
// いまの進捗（ステータス行の右側）と、その点滅の表
const progress = atom({ plugin: 'usage-meter', key: 'progress' } as const, { state: 'none', trail: [] }, {
  shape: 'progress-1',
})
const blink = atom({ plugin: 'usage-meter', key: 'blink' } as const, true, {
  shape: 'blink-1',
})

const MODEL_FAMILIES = [
  { key: 'opus', name: 'Opus', color: '#c084fc' },
  { key: 'sonnet', name: 'Sonnet', color: '#60a5fa' },
  { key: 'haiku', name: 'Haiku', color: '#4ade80' },
  { key: 'fable', name: 'Fable', color: '#fbbf24' },
]

// モデルの id / エイリアスから色と短い名前を決める（例: claude-opus-5-5 → Opus 5.5）
function modelInfo(model: string | undefined): { name: string; color: string } {
  const raw = (model ?? '').trim()
  if (!raw) return { name: '?', color: 'gray' }
  const lower = raw.toLowerCase()
  const fam = MODEL_FAMILIES.find(f => lower.includes(f.key))
  if (!fam) return { name: raw.slice(0, 12), color: 'gray' }
  // 語の直後の「5-5」「5.5」「5」だけ版とみなす（日付や [1m] は拾わない）
  const m = new RegExp(`${fam.key}[-. ]?(\\d{1,2})(?:[-.](\\d{1,2}))?(?!\\d)`).exec(lower)
  const ver = m ? (m[2] ? `${m[1]}.${m[2]}` : m[1]) : ''
  return { name: ver ? `${fam.name} ${ver}` : fam.name, color: fam.color }
}

const clamp = (n: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, n))
const pad2 = (n: number) => String(n).padStart(2, '0')

// 日本時間 (UTC+9 固定) の各要素
const jst = (ms: number) => {
  const d = new Date(ms + 9 * HOUR)
  return {
    wday: d.getUTCDay(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    min: d.getUTCMinutes(),
  }
}

const parseReset = (l: UsageLimit): number | undefined => {
  if (!l.resetsAt) return undefined
  const t = Date.parse(l.resetsAt)
  return Number.isNaN(t) ? undefined : t
}

const normalize = (list: readonly UsageLimit[] | undefined): UsageLimit[] =>
  (list ?? []).map(l => ({
    kind: l.kind,
    percentUsed: l.percentUsed,
    ...(l.resetsAt ? { resetsAt: l.resetsAt } : {}),
  }))

const sorted = (list: UsageLimit[]) =>
  [...list].sort((a, b) => orderOf(a.kind) - orderOf(b.kind))

const levelColor = (pct: number) =>
  pct >= 80 ? '#f87171' : pct >= 50 ? '#facc15' : '#4ade80'

const PARTIAL = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉']

// 1/8 セル単位でなめらかに伸びるバー
const bar = (pct: number, width: number) => {
  const eighths = clamp(
    Math.round((clamp(pct, 0, 100) / 100) * width * 8),
    0,
    width * 8,
  )
  const full = Math.floor(eighths / 8)
  const part = PARTIAL[eighths % 8] ?? ''
  return {
    on: '█'.repeat(full) + part,
    off: '░'.repeat(Math.max(0, width - full - (part ? 1 : 0))),
  }
}

const thinBar = (pct: number, width: number) => {
  const filled = clamp(Math.round((clamp(pct, 0, 100) / 100) * width), 0, width)
  return { on: '▃'.repeat(filled), off: '▁'.repeat(width - filled) }
}

const remainShort = (ms: number, isWeek: boolean) => {
  const mins = Math.max(0, Math.ceil(ms / 60_000))
  const d = Math.floor(mins / 1440)
  const h = Math.floor((mins % 1440) / 60)
  const m = mins % 60
  if (isWeek && d > 0) return `${d}d${h}h`
  return h > 0 ? `${h}h${pad2(m)}m` : `${m}m`
}

const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土']

// 週間枠は「(日)23:00」、5時間枠は「23:00」
const resetClock = (at: number, isWeek: boolean) => {
  const j = jst(at)
  const hm = `${j.hour}:${pad2(j.min)}`
  return isWeek ? `(${WEEKDAYS[j.wday]})${hm}` : hm
}

const RESUME_PROMPT = '使用量がリセットされました。中断した作業の続きを再開してください。'
const RESUME_DELAY_MS = 2 * 60_000

// 高い窓のうち最も遅いリセットの 2 分後（JST）を再開時刻にして、cron と表示用の文字列を返す
const resumePlan = (high: UsageLimit[]) => {
  const times = high.map(parseReset).filter((t): t is number => t !== undefined)
  if (times.length === 0) return undefined
  const at = Math.max(...times) + RESUME_DELAY_MS
  const j = jst(at)
  return {
    cron: `${j.min} ${j.hour} ${j.day} ${j.month} *`,
    label: `${j.month}/${j.day} (${WEEKDAYS[j.wday]}) ${j.hour}:${pad2(j.min)}`,
  }
}

// 再開予約の指示文。再開時刻が取れなければ空
const resumeText = (high: UsageLimit[]) => {
  const plan = resumePlan(high)
  if (!plan) return ''
  return `中断する前に、CronCreate で再開を1回だけ予約すること（cron: \`${plan.cron}\`、recurring: false、prompt: 『${RESUME_PROMPT}』）。先に CronList を見て、同じ prompt の予約が既にあれば作らないこと。予約したら再開時刻（${plan.label}）をユーザーに伝えること。`
}

const elapsedText = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000))
  return s < 60 ? `${s}秒` : `${Math.floor(s / 60)}分`
}

const durationText = (ms: number) => {
  const s = Math.round(ms / 1000)
  return s < 60 ? `${s}秒` : `${Math.floor(s / 60)}分${pad2(s % 60)}秒`
}

// 全角を 2 列として数え、max 列に収まるよう末尾を「…」で切る
const cut = (text: string, max: number) => {
  let w = 0
  let out = ''
  for (const ch of text) {
    const cw = charWidth(ch)
    if (w + cw > max - 1) return `${out}…`
    w += cw
    out += ch
  }
  return out
}

const warnLimits = (list: UsageLimit[]) =>
  list.filter(l => WATCHED.includes(l.kind) && l.percentUsed >= WARN_PCT)

const warnText = (l: UsageLimit) => {
  const at = parseReset(l)
  const isWeek = l.kind === 'seven_day'
  const clock = at !== undefined ? `、リセット ${resetClock(at, isWeek)}` : ''
  return `${LABEL[l.kind] ?? l.kind} ${Math.round(l.percentUsed)}%${clock}`
}

const statusLine = (list: UsageLimit[], now: number): string | undefined => {
  const five = list.find(l => l.kind === 'five_hour')
  const week = list.find(l => l.kind === 'seven_day')
  const mini = (pct: number) => {
    const n = clamp(Math.round(pct / 20), 0, 5)
    return '▰'.repeat(n) + '▱'.repeat(5 - n)
  }
  const parts: string[] = []
  if (five) {
    const at = parseReset(five)
    let left = ''
    if (at !== undefined) {
      const mins = Math.max(0, Math.ceil((at - now) / 60_000))
      left = ` (${Math.floor(mins / 60)}:${pad2(mins % 60)})`
    }
    parts.push(`5h ${mini(five.percentUsed)} ${Math.round(five.percentUsed)}%${left}`)
  }
  if (week) {
    parts.push(`週 ${mini(week.percentUsed)} ${Math.round(week.percentUsed)}%`)
  }
  const fable = shown(list).find(l => isFable(l.kind))
  if (fable) {
    parts.push(`Fable ${mini(fable.percentUsed)} ${Math.round(fable.percentUsed)}%`)
  }
  return parts.length ? parts.join(' │ ') : undefined
}

// 端末の StatusLine に自分で描けているか（描けているあいだはピン留めしない）
let drawsStatusLine = false
let blinkTimer: ReturnType<Engine['clock']['every']> | undefined

const isRunningAgent = (a: UsageAgent) => !FINAL.includes(a.status)

// 進捗の印に出すサブエージェント: 実行中のもの全部＋このターンで終わったもの
function dotsOf(agentList: UsageAgent[], p: UsageProgress): ProgressDot[] {
  const rows = agentList.filter(
    a =>
      isRunningAgent(a) ||
      (a.startedAt !== undefined && p.startedAt !== undefined && a.startedAt >= p.startedAt),
  )
  rows.sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity))
  return rows.map(a => ({
    status: a.status,
    color: a.model ? modelInfo(a.model).color : 'cyan',
  }))
}

// 作業の目安ファイル。描画のたびには読まず、点滅タイマーの中で 2 秒に 1 回だけ非同期に読む（読めない・不正は黙って無視）
const ETA_REL = '.claude/usage-meter-eta.json'
const ETA_CACHE_MS = 2000
let etaCache: EtaFile | undefined
let etaReadAt = 0
let etaReading = false

async function refreshEta($: Engine) {
  if (etaReading) return
  const t = await $.clock.now()
  if (t - etaReadAt < ETA_CACHE_MS) return
  etaReading = true
  etaReadAt = t
  try {
    const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
    if (!home) {
      etaCache = undefined
      return
    }
    const j: unknown = JSON.parse(await $.fs.read(`${home.split('\\').join('/')}/${ETA_REL}`))
    etaCache = j !== null && typeof j === 'object' ? (j as EtaFile) : undefined
  } catch {
    etaCache = undefined
  } finally {
    etaReading = false
  }
}

// いまの目安の表示（メインが動いている／サブ待ちのときだけ）
function etaFor(p: UsageProgress, dots: ProgressDot[], now: number) {
  const active =
    p.state === 'running' ||
    (p.state === 'done' && dots.some(d => !FINAL.includes(d.status)))
  return active ? etaText(etaCache, p.startedAt, now) : undefined
}

const isActive = (p: UsageProgress, dots: ProgressDot[]) =>
  p.state === 'running' || p.waiting !== undefined || dots.some(d => !FINAL.includes(d.status))

// 動きがあるあいだだけ点滅タイマーを回す
async function syncBlink($: Engine) {
  const p = await read($, progress)
  const dots = dotsOf(await read($, agents), p)
  if (isActive(p, dots)) {
    if (!blinkTimer) blinkTimer = $.clock.every(600, () => { void tickBlink($) })
    return
  }
  if (blinkTimer) {
    blinkTimer.cancel()
    blinkTimer = undefined
  }
  if (!(await read($, blink))) await update($, blink, () => true)
}

async function tickBlink($: Engine) {
  const p = await read($, progress)
  const dots = dotsOf(await read($, agents), p)
  if (!isActive(p, dots)) {
    await syncBlink($)
    return
  }
  await refreshEta($)
  await update($, blink, b => !b)
}

// ステータス行（ピン留め）を出す。StatusLine 側で描けているときは何もしない
async function pushStatus($: Engine) {
  // 端末の StatusLine に描けているあいだは、ピン留めを毎回外す（二重表示にしない）
  if (drawsStatusLine) {
    $.ui.status(undefined)
    return
  }
  const base = statusLine(await read($, limits), await $.clock.now())
  const p = await read($, progress)
  const dots = dotsOf(await read($, agents), p)
  const prog = plainText(segments(p, dots, true, 60, etaFor(p, dots, await $.clock.now())))
  const text = base && prog ? `${base} │ ${prog}` : base || prog || undefined
  $.ui.status(text)
}

async function refresh($: Engine) {
  const u = await $.session.usage()
  const list = normalize(u.rateLimits)
  await update($, limits, () => list)
  await pushStatus($)
}

// 5h がしきい値（95/97）以上で、まだ止めていない枠なら止める（その枠を記録して StopInfo を返す）
async function checkAutoStop($: Engine) {
  const st = await read($, autoStop)
  const pct = await read($, stopPct)
  const info = judgeStop(await read($, limits), await $.clock.now(), pct)
  if (!info || !isNewWindow(info, st.lastKey, st.lastPct)) return undefined
  await update($, autoStop, () => ({ lastKey: info.key, lastPct: info.pct }))
  return info
}

// メインループのモデルを読み直して保存する。失敗しても落とさない
async function refreshModel($: Engine) {
  try {
    const m = await $.session.model()
    await update($, mainModel, () => m)
  } catch {
    // 取れなければ保存済みの値のまま
  }
}

// 同じ窓・同じリセット周期では 1 回だけ toast を出す。90% 未満に戻れば記録を消す
async function notifyHigh($: Engine, list: UsageLimit[]) {
  for (const kind of WATCHED) {
    const l = list.find(x => x.kind === kind)
    if (!l) continue
    const key = `${kind}|${l.resetsAt ?? ''}`
    if (l.percentUsed < CLEAR_PCT) {
      await update($, notified, ks => ks.filter(k => !k.startsWith(`${kind}|`)))
    } else if (l.percentUsed >= WARN_PCT) {
      const seen = await read($, notified)
      if (seen.includes(key)) continue
      await update($, notified, ks => [
        ...ks.filter(k => !k.startsWith(`${kind}|`)),
        key,
      ])
      const at = parseReset(l)
      const clock =
        at !== undefined ? `（リセット ${resetClock(at, kind === 'seven_day')}）` : ''
      $.ui.toast(`⚠ ${LABEL[kind] ?? kind}の使用量が ${WARN_PCT}% を超えました${clock}`)
    }
  }
}

// 通知音 (Windows)。失敗は無視し、wav が無ければシステム音にする。
function playSound($: Engine, isOk: boolean) {
  const wav = isOk
    ? 'C:\\Windows\\Media\\Windows Unlock.wav'
    : 'C:\\Windows\\Media\\Windows Critical Stop.wav'
  const fallback = isOk ? 'Asterisk' : 'Hand'
  const script =
    `if (Test-Path '${wav}') { (New-Object Media.SoundPlayer '${wav}').PlaySync() } ` +
    `else { [System.Media.SystemSounds]::${fallback}.Play(); Start-Sleep -Milliseconds 800 }`
  $.process
    .run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script], {
      timeoutMs: 15_000,
    })
    .catch(() => {})
}

// toast は常に、OS 通知と音は 🔔 がオンのときだけ（hasSound が false なら音なし）
async function announce($: Engine, text: string, isOk: boolean, hasSound = true) {
  $.ui.toast(text)
  const store = await $.store.get('enabled')
  if (store === false) return
  try {
    await $.ui.notify(text, { title: 'Claude Code' })
  } catch {
    // 通知できなくても続ける
  }
  if (hasSound) playSound($, isOk)
}

// $.agent.list() を読み直して保存し、実行中 → 完了/失敗に変わったものを通知する
async function syncAgents($: Engine, isQuiet: boolean) {
  let rows: Awaited<ReturnType<Engine['agent']['list']>>
  try {
    rows = await $.agent.list()
  } catch {
    return
  }
  const meta = await read($, agentMeta)
  const prev = await read($, agents)
  const list: UsageAgent[] = rows.map(a => ({
    id: a.id,
    description: a.description,
    type: a.type,
    status: a.status,
    ...(meta[a.id]?.startedAt !== undefined ? { startedAt: meta[a.id]?.startedAt } : {}),
    ...(meta[a.id]?.tool ? { tool: meta[a.id]?.tool } : {}),
    ...(meta[a.id]?.model ? { model: meta[a.id]?.model } : {}),
  }))
  await update($, agents, () => list)

  const prevById = new Map(prev.map(p => [p.id, p.status]))
  for (const a of list) {
    if (!FINAL.includes(a.status)) continue
    const before = prevById.get(a.id)
    // 初回の同期や、以前から終わっているものは通知しない
    if (isQuiet || before === undefined || FINAL.includes(before)) continue
    const isOk = a.status === 'completed'
    await announce(
      $,
      `${isOk ? '✓ サブエージェント完了' : '✗ サブエージェント失敗'}: ${a.description}`,
      isOk,
      false,
    )
  }
}

// パネルを出す。/reload-plugins のあとは「頼まれていない open」になり、狭い端末（110〜144桁未満）では
// 置かれずに待ってしまう。置けなかったら印を残し、次にその人がプロンプトを送ったとき（＝頼まれた open）に開き直す。
// その人が自分で閉じたときは、ふたたび /usage-meter するまで勝手に開かない（$.store に残すので再読み込み後も同じ）
let pendingOpen = false
async function ensurePane($: Engine) {
  if ((await $.store.get('paneClosed')) === true) { pendingOpen = false; return }
  try {
    const r = await $.ui.open({ id: PANE, title: TITLE, columns: PANE_COLUMNS })
    pendingOpen = !r.isPlaced
  } catch {
    pendingOpen = true
  }
}

// フックはファイル直下で宣言する必要がある（register 内の const だと読み込みエラー）
async function openPane($: Engine) {
  await $.store.set('paneClosed', false)
  await $.ui.open({ id: PANE, title: TITLE, columns: PANE_COLUMNS })
  pendingOpen = false
  try {
    await refresh($)
  } catch {
    // 取得失敗時は保存済みの値を表示
  }
  await refreshModel($)

  return { text: '使用量パネルを開きました。' }
}

async function setTool($: Engine, id: string, tool: string | undefined) {
  await update($, agentMeta, m => ({
    ...m,
    [id]: { ...m[id], tool },
  }))
}

export const register: Register = (on, options) => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'usage-meter',
      description: '5時間・週間の使用量をパネルで表示',
    })
    await $.command.register({
      name: 'um',
      description: '使用量パネルを開く（/usage-meter の短縮）',
    })
    try {
      await refresh($)
    } catch {
      // 初期値が取れなくても measure で補われる
    }
    {
      const t = await $.clock.now()
      await update($, nowAtom, () => t)
    }
    await refreshModel($)
    await syncAgents($, true)
    await ensurePane($)
    $.clock.every(30_000, () => {
      void (async () => {
        const t = await $.clock.now()
        await update($, nowAtom, () => t)
        await pushStatus($)
        await refreshModel($)
        await syncAgents($, false)
        await syncBlink($)
      })()
    })
    await syncBlink($)

    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    const list = normalize(e.rateLimits)
    await update($, limits, () => list)
    await pushStatus($)
    await notifyHigh($, list)

    return next(e)
  })

  // 95% 以上の窓があるあいだ、モデルに伝える
  on('prompt.compose', async ($, e, next) => {
    const out = await next(e)
    const high = warnLimits(await read($, limits))
    if (high.length === 0) return out

    return {
      sections: [
        ...out.sections,
        {
          id: 'usage-meter:warning',
          scope: 'session',
          text: `使用量の上限が近い（${high.map(warnText).join('、')}）。作業は区切りのよいところで止め、未完了の作業と次にやることを短く報告すること。サブエージェントの起動や大きな探索は避けること。${resumeText(high)}`,
        },
      ],
    }
  })

  on('agent.spawn', async ($, e, next) => {
    const out = await next(e)
    if (out.agentId) {
      const id = out.agentId
      const t = await $.clock.now()
      await update($, agentMeta, m => ({
        ...m,
        [id]: { ...m[id], startedAt: t, ...(out.model ? { model: out.model } : {}) },
      }))
    }
    await syncAgents($, false)
    await syncBlink($)
    await pushStatus($)

    return out
  })

  // メインのターンが始まったら進捗を作り直す
  on('turn.start', async ($, e, next) => {
    if (e.agentId) return next(e)
    const t = await $.clock.now()
    await update($, progress, () => startTurn(t))
    await syncBlink($)
    await pushStatus($)
    return next(e)
  })

  // 5h が上限に近いとき、次のツール呼び出しを止めて作業を区切らせる（枠ごとに 1 回）
  on('tool.call', async ($, e, next) => {
    const stop = await checkAutoStop($)
    if (stop) {
      const msg = stopMessage(stop)
      await announce($, `⏸ ${msg}`, false)
      return {
        deny: `止めて。${msg}。これ以上ツールを呼ばず、いまの状況（完了したこと・未完了のこと・次にやること）を短く報告してターンを終えること。ユーザーが続行を指示したら、以降は止めずに続けてよい。`,
      }
    }
    const id = e.agentId
    if (!id) {
      const t = await $.clock.now()
      await update($, progress, p => noteTool(p, e.tool, t))
      await syncBlink($)
      await pushStatus($)
      return next(e)
    }
    await setTool($, id, e.tool)
    const ran = await next(e)
    await setTool($, id, undefined)

    return ran
  })

  on('turn.complete', async ($, e, next) => {
    await syncAgents($, false)
    if (!e.agentId) {
      await update($, progress, p => finishTurn(p, e.reason, e.durationMs))
    }
    await syncBlink($)
    await pushStatus($)
    if (!e.agentId && !e.isAborted && e.durationMs >= LONG_TURN_MS) {
      await announce(
        $,
        `✓ Claude の作業が終わりました（${durationText(e.durationMs)}）`,
        true,
      )
    }

    return next(e)
  })

  // 操作待ちの表示。idle になってもターンが running のままなら done にする（turn.complete の聞き逃し対策）
  on('session.state', async ($, e, next) => {
    if (e.status === 'waiting') {
      await update($, progress, p => setWaiting(p, e.waitingFor ?? 'input needed'))
    } else if (e.status === 'busy') {
      await update($, progress, p => setWaiting(p, undefined))
    } else {
      await update($, progress, p => {
        const q = setWaiting(p, undefined)
        return q.state === 'running' ? { ...q, state: 'done' as const } : q
      })
    }
    await syncBlink($)
    await pushStatus($)
    return next(e)
  })

  // /usage-meter と短縮の /um は同じ動き
  // 再読み込みのあと置けなかったパネルを、その人のプロンプトに合わせて開く（頼まれた open は幅に関係なく置かれる）
  on('prompt.submit', async ($, e, next) => {
    if (pendingOpen) {
      const open = (await $.ui.panes()).some(p => p.id === PANE && p.isPlaced)
      if (open) pendingOpen = false
      else await ensurePane($)
    }
    return next(e)
  })

  // その人が閉じたら覚える（再読み込みで勝手に開き直さない）。プラグインの入れ替え（unload）は閉じたうちに入れない
  on('ui.close', async ($, e, next) => {
    if (e.id === PANE && e.origin.kind === 'person') { await $.store.set('paneClosed', true); pendingOpen = false }
    return next(e)
  })

  on('command.run', { command: 'usage-meter' }, openPane)
  on('command.run', { command: 'um' }, openPane)

  // 端末のステータス行。色と本物の点滅で進捗を描く（描画フックの中では update を呼ばない）
  on('ui.render', { component: 'StatusLine' }, async ($, e, next) => {
    // 本人の statusLine コマンドがある／組織管理／行の余裕が無いときは手を出さず、ピン留め表示に戻す
    if (e.props.text !== null || e.props.isManaged || e.props.maxRows < 1) {
      if (drawsStatusLine) {
        drawsStatusLine = false
        void pushStatus($)
      }
      return next(e)
    }
    if (!drawsStatusLine) {
      drawsStatusLine = true
      // ピン留めを外すのは描画の外で行う（描画フックの中からでは外れなかった）
      $.clock.after(0, () => { void pushStatus($) })
    }
    const { Box, Text } = $.ui.resolve(e)
    const list = await read($, limits)
    const stamp = await read($, nowAtom) // 30 秒ごとの再描画の購読を兼ねる
    const p = await read($, progress)
    const isOn = await read($, blink)
    const dots = dotsOf(await read($, agents), p)
    const base = statusLine(list, stamp > 0 ? stamp : await $.clock.now()) ?? ''
    const SEP = '  │  '
    const budget = e.props.columns - colWidth(base) - colWidth(SEP) - 2
    const segs = segments(p, dots, isOn, budget, etaFor(p, dots, await $.clock.now()))
    return (
      <Box>
        <Text wrap="truncate-end">
          <Text color="warning">{base}</Text>
          {segs.length > 0 && <Text dimColor>{SEP}</Text>}
          {segs.map((s, i) =>
            s.tone === 'dim' ? (
              <Text key={String(i)} dimColor>{s.text}</Text>
            ) : s.tone === 'plain' ? (
              <Text key={String(i)}>{s.text}</Text>
            ) : s.tone === 'ok' ? (
              <Text key={String(i)} color="#4ade80">{s.text}</Text>
            ) : s.tone === 'bad' ? (
              <Text key={String(i)} color="#f87171">{s.text}</Text>
            ) : isOn ? (
              <Text key={String(i)} bold color={s.color ?? '#38bdf8'}>{s.text}</Text>
            ) : (
              <Text key={String(i)} dimColor>{s.text}</Text>
            ),
          )}
        </Text>
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const list = shown(sorted(await read($, limits)))
    const stamp = await read($, nowAtom) // 再描画の購読を兼ねる
    const agentList = await read($, agents)
    const main = modelInfo(await read($, mainModel))
    const now = await $.clock.now()
    const isOn = (await $.store.get('enabled')) !== false
    const j = jst(stamp > 0 ? stamp : now)
    const updated = `${pad2(j.hour)}:${pad2(j.min)}`

    const toggle = async () => {
      await $.store.set('enabled', !isOn)
      void $.ui.invalidate('ui.render')
    }

    const pct = await read($, stopPct)
    const togglePct = async () => {
      await update($, stopPct, v => nextStopPct(v))
      void $.ui.invalidate('ui.render')
    }

    const title = (
      <Box justifyContent="space-between">
        <Text bold>Claude 使用量</Text>
        <Box>
          <Text dimColor>{updated} </Text>
          <Button key="toggle" onPress={toggle}>
            {isOn ? '🔔' : '🔕'}
          </Button>
        </Box>
      </Box>
    )

    // 色の凡例（27 列）。色は MODEL_FAMILIES を共有する
    const legendRow = (
      <Text>
        {MODEL_FAMILIES.map((f, i) => (
          <Text key={f.key}>
            {i > 0 ? ' ' : ''}
            <Text color={f.color}>●</Text>
            <Text dimColor>{f.name}</Text>
          </Text>
        ))}
      </Text>
    )

    const modelRow = (
      <Box justifyContent="space-between">
        <Text>
          <Text color={main.color}>● </Text>
          <Text bold>{main.name}</Text>
          <Text dimColor>  メイン</Text>
        </Text>
        <Button key="stop-pct" onPress={togglePct}>
          {`停止 ${pct}%`}
        </Button>
      </Box>
    )

    // サブエージェント欄 (使用量カードを優先し、行数に収まる分だけ)
    const rowsLeft =
      (e.viewport?.rows ?? 40) - 3 - (list.length === 0 ? 2 : list.length * 9) - 1 - 1 - 1
    const running = agentList.filter(a => !FINAL.includes(a.status))
    const finished = agentList
      .filter(a => a.status === 'completed' || a.status === 'failed')
      .slice(-3)
      .reverse()
    let budget = rowsLeft - 2
    const runShown = []
    for (const a of running) {
      if (budget < 1) break
      runShown.push(a)
      budget -= 1
    }
    const finShown = budget > 0 ? finished.slice(0, budget) : []

    const agentSection = (
      <Box flexDirection="column" marginTop={1}>
        {running.length === 0 && finShown.length === 0 ? (
          <Text dimColor>サブエージェントはいません</Text>
        ) : (
          <Text bold>サブエージェント {running.length}件実行中</Text>
        )}
        {rowsLeft >= 3 &&
          runShown.map(a => {
            const mi = a.model ? modelInfo(a.model) : undefined
            const el = a.startedAt !== undefined ? elapsedText(now - a.startedAt) : ''
            const elW = el ? colWidth(el) + 1 : 0
            const desc = cut(a.description, PANE_COLUMNS - 2 - elW)
            // 幅に余裕があるときだけ tool を後ろに足す
            const room = PANE_COLUMNS - 2 - colWidth(desc) - elW - 1
            const tool = a.tool && colWidth(a.tool) <= room ? a.tool : ''
            return (
              <Text>
                <Text color={mi?.color ?? 'cyan'}>● </Text>
                {desc}
                {el && <Text dimColor> {el}</Text>}
                {tool && <Text dimColor> {tool}</Text>}
              </Text>
            )
          })}
        {rowsLeft >= 3 &&
          finShown.map(a => (
            <Text dimColor>
              <Text color={a.status === 'completed' ? 'green' : 'red'}>
                {a.status === 'completed' ? '✓' : '✗'}
              </Text>{' '}
              {cut(a.description, 20)}
            </Text>
          ))}
      </Box>
    )

    if (list.length === 0) {
      return (
        <Box flexDirection="column">
          {title}
          {modelRow}
          {legendRow}
          <Text dimColor>
            まだ使用量のデータがありません（Claude.ai サブスクでの最初の応答後に表示されます）
          </Text>
          {agentSection}
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
        {title}
        {modelRow}
        {legendRow}
        {list.map(l => {
          const pct = clamp(l.percentUsed, 0, 100)
          const color = levelColor(pct)
          const winMs = windowOf(l.kind)
          const isWeek = isWeekKind(l.kind)
          const at = parseReset(l)

          let elapsed: number | undefined
          let reset = null
          let timeRow = null
          let pace = null
          if (at !== undefined) {
            const leftMs = Math.max(0, at - now)
            reset = (
              <Text wrap="truncate-end">
                リセット {remainShort(leftMs, isWeek)}後{' '}
                <Text dimColor>
                  {isWeek ? resetClock(at, true) : `(${resetClock(at, false)})`}
                </Text>
              </Text>
            )
            if (winMs) {
              elapsed = clamp(
                Math.round(((winMs - leftMs) / winMs) * 100),
                0,
                100,
              )
              timeRow = <Text dimColor>時間の進み {elapsed}%</Text>
              const diff = pct - elapsed
              pace =
                diff >= 10 ? (
                  <Text color={pct >= 80 ? '#f87171' : '#facc15'} bold>
                    ⚠ 速め
                  </Text>
                ) : diff <= -10 ? (
                  <Text color="#4ade80">✓ 余裕</Text>
                ) : (
                  <Text color="#4ade80">● 順調</Text>
                )
            }
          }

          const used = bar(pct, BAR_WIDTH)
          const tb = thinBar(elapsed ?? 0, BAR_WIDTH)

          return (
            <Box
              flexDirection="column"
              borderStyle="round"
              borderColor={color}
              paddingX={1}
              marginTop={1}
            >
              <Box justifyContent="space-between">
                <Text bold>{labelOf(l.kind)}</Text>
                <Text bold color={color}>
                  {Math.round(pct)}%
                </Text>
              </Box>
              <Text>
                <Text color={color}>{used.on}</Text>
                <Text color="#3f3f46">{used.off}</Text>
              </Text>
              {elapsed !== undefined && (
                <Text>
                  <Text color="#38bdf8">{tb.on}</Text>
                  <Text color="#3f3f46">{tb.off}</Text>
                </Text>
              )}
              {timeRow}
              {pace}
              {reset}
            </Box>
          )
        })}
        <Text dimColor>上＝使用量／下＝時間の進み</Text>
        {agentSection}
      </Box>
    )
  })
}
