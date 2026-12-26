import type { AgentRelaySession } from '@/types'

export function formatOrdinal(n: number): string {
  const num = Math.max(1, Math.floor(n))
  const mod100 = num % 100
  if (mod100 >= 11 && mod100 <= 13) return `${num}th`
  switch (num % 10) {
    case 1:
      return `${num}st`
    case 2:
      return `${num}nd`
    case 3:
      return `${num}rd`
    default:
      return `${num}th`
  }
}

/**
 * Compute 1-based queue positions per agent. If an agent currently has an
 * occupied ('active' or 'awaiting_start') customer, their first queued customer
 * is position 2 ("2nd"), next is 3 ("3rd"), etc.
 */
export function computeQueuePositions(
  sessions: Array<
    Pick<AgentRelaySession, 'id' | 'agent_user_id' | 'status' | 'queued_at'>
  >,
): Map<string, number> {
  const positions = new Map<string, number>()
  const occupiedAgents = new Set<string>()
  const queuedByAgent = new Map<
    string,
    Array<Pick<AgentRelaySession, 'id' | 'agent_user_id' | 'status' | 'queued_at'>>
  >()

  for (const s of sessions) {
    if (s.status === 'active' || s.status === 'awaiting_start') {
      occupiedAgents.add(s.agent_user_id)
    } else if (s.status === 'queued') {
      const list = queuedByAgent.get(s.agent_user_id) ?? []
      list.push(s)
      queuedByAgent.set(s.agent_user_id, list)
    }
  }

  for (const [agentId, list] of queuedByAgent.entries()) {
    list.sort((a, b) => Date.parse(a.queued_at) - Date.parse(b.queued_at))
    const offset = occupiedAgents.has(agentId) ? 2 : 1
    list.forEach((s, idx) => {
      positions.set(s.id, offset + idx)
    })
  }

  return positions
}

export function formatRelayHeaderChip(
  session: Pick<AgentRelaySession, 'status'>,
  agentName: string,
  queuePosition?: number,
): string | null {
  const name = agentName.trim() || 'Agent'
  if (session.status === 'active' || session.status === 'awaiting_start') {
    return `With ${name} on WhatsApp`
  }
  if (session.status === 'queued') {
    return `Queued for ${name} · ${formatOrdinal(queuePosition ?? 2)}`
  }
  return null
}

export function formatRelayComposerNotice(
  session: Pick<AgentRelaySession, 'status'>,
  agentName: string,
): string | null {
  const name = agentName.trim() || 'Agent'
  if (session.status === 'active' || session.status === 'awaiting_start') {
    return `${name} is replying from WhatsApp`
  }
  if (session.status === 'queued') {
    return `Queued for ${name}`
  }
  return null
}

export function formatSidebarRelayProblem(
  session: Pick<AgentRelaySession, 'status' | 'end_reason' | 'summary_error'>,
  agentName: string,
): string | null {
  const name = agentName.trim() || 'Agent'
  if (session.status === 'awaiting_start') {
    return `Waiting for ${name} to tap Start chat`
  }
  if (session.end_reason === 'summary_failed') {
    const err = session.summary_error?.trim() || 'Delivery failed'
    return `Couldn't reach ${name} on WhatsApp: ${err}`
  }
  return null
}
