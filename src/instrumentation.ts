export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { startBroadcastRetryScheduler } = await import(
      '@/lib/whatsapp/broadcast-retry-scheduler'
    )
    startBroadcastRetryScheduler()
  }
}
