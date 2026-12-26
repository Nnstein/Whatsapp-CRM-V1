import type { SupabaseClient } from '@supabase/supabase-js'

import {
  startRelayHandoff,
  type StartRelayHandoffResult,
} from './relay-service'

export interface NotifyFlowHandoffInput {
  db: SupabaseClient
  accountId: string
  conversationId: string
  flowRunId?: string
  assignedAgentId?: string | null
  note?: string | null
  baseUrl?: string
  skipCustomerWaitingMessage?: boolean
}

/**
 * Resolve a flow handoff through the unified WhatsApp agent relay lifecycle.
 * Falls back to CRM-only human ownership + admin notification when the relay
 * is disabled, no agent resolves, or the agent has no valid WhatsApp phone.
 */
export async function notifyFlowHandoff(
  input: NotifyFlowHandoffInput,
): Promise<StartRelayHandoffResult> {
  return startRelayHandoff({
    db: input.db,
    accountId: input.accountId,
    conversationId: input.conversationId,
    flowRunId: input.flowRunId,
    assignedAgentId: input.assignedAgentId,
    note: input.note,
    skipCustomerWaitingMessage: input.skipCustomerWaitingMessage,
  })
}
