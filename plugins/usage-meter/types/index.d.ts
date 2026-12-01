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

/** ステータス行の右側に出す「いまの進捗」 */
export type UsageProgress = {
  /** none=まだターンなし / running=メインのターン実行中 / done / aborted / error */
  state: 'none' | 'running' | 'done' | 'aborted' | 'error'
  /** 通った工程（初めて通った順）と、その工程のツール呼び出し回数 */
  trail: { label: string; count: number }[]
  /** いまの工程のラベル（trail のどれか）。ターン開始直後でツール未使用なら無し＝「考え中」 */
  current?: string
  /** 人の操作待ちのときの表示（'許可待ち' | '入力待ち'）。待っていなければ無し */
  waiting?: string
  /** メインのターンが始まった時刻（ms） */
  startedAt?: number
  /** 終わったターンの長さ（ms） */
  durationMs?: number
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
      /** いまの進捗（ステータス行の右側） */
      progress: Shaped<UsageProgress>
      /** 点滅の表（true=点灯） */
      blink: Shaped<boolean>
    }
  }
}
