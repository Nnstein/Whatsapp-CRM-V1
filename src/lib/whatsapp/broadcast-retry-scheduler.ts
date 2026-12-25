import { supabaseAdmin } from '@/lib/automations/admin-client'
import { processDueBroadcastRetries } from '@/lib/whatsapp/broadcast-retry'

const DEFAULT_INTERVAL_MS = 15 * 60 * 1000
const MIN_INTERVAL_MS = 60 * 1000
const INITIAL_DELAY_MS = 60 * 1000

interface SchedulerState {
  started: boolean
  inFlight: boolean
  intervalTimer: ReturnType<typeof setInterval> | null
  initialTimer: ReturnType<typeof setTimeout> | null
}

const GLOBAL_KEY = '__primaBroadcastRetryScheduler__'

function getState(): SchedulerState {
  const g = globalThis as unknown as Record<string, SchedulerState | undefined>
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = {
      started: false,
      inFlight: false,
      intervalTimer: null,
      initialTimer: null,
    }
  }
  return g[GLOBAL_KEY]!
}

function getIntervalMs(): number {
  const raw = Number(process.env.BROADCAST_RETRY_INTERVAL_MS)
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_INTERVAL_MS
  return Math.max(MIN_INTERVAL_MS, Math.round(raw))
}

function shouldSkipScheduler(): boolean {
  if (typeof window !== 'undefined') return true
  if (process.env.DISABLE_INTERNAL_SCHEDULER === 'true') return true
  if (process.env.NODE_ENV === 'test') return true
  if (process.env.CI === 'true') return true
  if (
    process.env.NEXT_PHASE === 'phase-production-build' ||
    process.env.NEXT_PHASE === 'phase-export'
  ) {
    return true
  }
  if (
    !process.env.NEXT_PUBLIC_SUPABASE_URL ||
    !process.env.SUPABASE_SERVICE_ROLE_KEY
  ) {
    return true
  }
  return false
}

async function runTick() {
  const state = getState()
  if (state.inFlight) return
  state.inFlight = true
  try {
    const result = await processDueBroadcastRetries(supabaseAdmin())
    if (result.processed > 0) {
      console.log('[broadcast-retry-scheduler] tick processed:', result)
    }
  } catch (err) {
    console.error(
      '[broadcast-retry-scheduler] tick error:',
      err instanceof Error ? err.message : err,
    )
  } finally {
    state.inFlight = false
  }
}

export function stopBroadcastRetryScheduler() {
  const state = getState()
  if (state.initialTimer) {
    clearTimeout(state.initialTimer)
    state.initialTimer = null
  }
  if (state.intervalTimer) {
    clearInterval(state.intervalTimer)
    state.intervalTimer = null
  }
  state.started = false
}

export function startBroadcastRetryScheduler() {
  if (shouldSkipScheduler()) return
  const state = getState()
  if (state.started) return

  const intervalMs = getIntervalMs()
  state.started = true

  state.initialTimer = setTimeout(() => {
    void runTick()
  }, INITIAL_DELAY_MS)
  state.initialTimer.unref?.()

  state.intervalTimer = setInterval(() => {
    void runTick()
  }, intervalMs)
  state.intervalTimer.unref?.()

  process.once('SIGTERM', stopBroadcastRetryScheduler)
  process.once('SIGINT', stopBroadcastRetryScheduler)

  console.log(
    `[broadcast-retry-scheduler] started (interval=${Math.round(intervalMs / 1000)}s)`,
  )
}
