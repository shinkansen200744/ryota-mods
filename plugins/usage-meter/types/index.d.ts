export type UsageLimit = {
  kind: string
  percentUsed: number
  resetsAt?: string
}

/** ペインに出すサブエージェント 1 件 */
export type UsageAgent = {
  id: string
  description: string
  type: string
  status: string
  startedAt?: number
  tool?: string
  model?: string
}

/** エージェントごとに自前で覚える開始時刻と今のツール */
export type UsageAgentMeta = {
  startedAt?: number
  tool?: string
  model?: string
}

/** 止めた時点の使用量（無い値は省く） */
export type UsageStopInfo = {
  /** いまの 5h / 週間 */
  five: number
  week?: number
  /** 止めた 5h 枠の resetsAt（無ければ 'none'） */
  key: string
  /** 止めたときのしきい値 */
  pct: number
}

/** 自動ストップの状態。lastKey の枠では止めない（枠ごとに 1 回） */
export type UsageAutoStop = {
  lastKey?: string
  /** 前回止めたときのしきい値 */
  lastPct?: number
}

declare module 'claude-code' {
  interface PluginState {
    'usage-meter': {
      limits: Shaped<UsageLimit[]>
      now: Shaped<number>
      /** 95% 超えを通知済みの `kind|resetsAt` */
      notified: Shaped<string[]>
      /** メインループのモデル（`$.session.model()` の値） */
      mainModel: Shaped<string>
      agents: Shaped<UsageAgent[]>
      agentMeta: Shaped<Record<string, UsageAgentMeta>>
      /** 自動ストップの状態（セッション内で 1 回だけ止める） */
      autoStop: Shaped<UsageAutoStop>
      /** 自動ストップのしきい値（95 か 97） */
      stopPct: Shaped<number>
    }
  }
}
