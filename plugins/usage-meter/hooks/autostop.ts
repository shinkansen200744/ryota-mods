// 自動ストップの判定（純粋関数。claude-code には依存しない）
import type { UsageLimit, UsageStopInfo } from '../types'

export const STOP_FIVE_PCT = 95 // 5h がこれ以上で止める（既定）
export const STOP_CHOICES = [95, 97] as const // ボタンで切り替える選択肢

// 95 ↔ 97 の次の値（想定外の値は既定に戻す）
export const nextStopPct = (cur: number) => (cur === 95 ? 97 : 95)

const parseAt = (l: UsageLimit): number | undefined => {
  if (!l.resetsAt) return undefined
  const t = Date.parse(l.resetsAt)
  return Number.isNaN(t) ? undefined : t
}

// リセット時刻を過ぎた窓は 0%。窓が無ければ undefined
export const pctOf = (
  list: readonly UsageLimit[] | undefined,
  kind: string,
  now: number,
): number | undefined => {
  const l = list?.find(x => x.kind === kind)
  if (!l) return undefined
  const at = parseAt(l)
  return at !== undefined && at <= now ? 0 : l.percentUsed
}

// 5h が pct% 以上なら StopInfo、そうでなければ undefined（週間は止める判定に使わない）
export function judgeStop(
  mine: readonly UsageLimit[] | undefined,
  now: number,
  pct: number = STOP_FIVE_PCT,
): UsageStopInfo | undefined {
  const five = pctOf(mine, 'five_hour', now)
  if (five === undefined || five < pct) return undefined
  const week = pctOf(mine, 'seven_day', now)
  const key = mine?.find(l => l.kind === 'five_hour')?.resetsAt ?? 'none'
  return { five, key, pct, ...(week !== undefined ? { week } : {}) }
}

// 同じ 5h 枠では 2 回止めない（lastKey は前回止めた枠の resetsAt）。
// ただし同じ枠でも、前回止めたときより高いしきい値で止まるなら新しく止める（95 → 97 に上げた場合）
export const isNewWindow = (
  info: UsageStopInfo,
  lastKey: string | undefined,
  lastPct?: number,
) => info.key !== lastKey || (lastPct !== undefined && info.pct > lastPct)

// toast / deny 用（deny は register 側で「止めて。」を頭に付ける）
export const stopMessage = (s: UsageStopInfo) =>
  `いったんストップ（5時間 ${Math.round(s.five)}% に到達）`
