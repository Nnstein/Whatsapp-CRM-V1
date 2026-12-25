import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const mocks = vi.hoisted(() => ({
  sendTemplateMessage: vi.fn(async () => ({ messageId: 'wamid.retry.1' })),
}))

vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTemplateMessage: mocks.sendTemplateMessage,
}))

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (value: string) => value,
}))

import {
  clampAutoRetryDays,
  computeNextRetryAt,
  isUsPhoneNumber,
  processDueBroadcastRetries,
  shouldSchedule131049Retry,
} from './broadcast-retry'

const NOW = new Date('2026-12-25T10:00:00.000Z')
const HOUR_MS = 60 * 60 * 1000

describe('broadcast-retry helpers', () => {
  it('identifies US (+1) phone numbers and allows other countries', () => {
    expect(isUsPhoneNumber('+14155550123')).toBe(true)
    expect(isUsPhoneNumber('14155550123')).toBe(true)
    expect(isUsPhoneNumber('+96594447272')).toBe(false)
    expect(isUsPhoneNumber('+2348146825458')).toBe(false)
    expect(isUsPhoneNumber('+447700900123')).toBe(false)
  })

  it('clamps retry window days to 1..7 with default 3', () => {
    expect(clampAutoRetryDays(0)).toBe(1)
    expect(clampAutoRetryDays(-4)).toBe(1)
    expect(clampAutoRetryDays(10)).toBe(7)
    expect(clampAutoRetryDays(undefined)).toBe(3)
    expect(clampAutoRetryDays(5)).toBe(5)
  })

  it('computes 24h -> 36h -> 48h backoff and stops past deadline', () => {
    const sevenDaysLater = new Date(NOW.getTime() + 7 * 24 * HOUR_MS).toISOString()
    expect(computeNextRetryAt(0, NOW, sevenDaysLater)).toBe(
      new Date(NOW.getTime() + 24 * HOUR_MS).toISOString(),
    )
    expect(computeNextRetryAt(1, NOW, sevenDaysLater)).toBe(
      new Date(NOW.getTime() + 36 * HOUR_MS).toISOString(),
    )
    expect(computeNextRetryAt(2, NOW, sevenDaysLater)).toBe(
      new Date(NOW.getTime() + 48 * HOUR_MS).toISOString(),
    )
    expect(computeNextRetryAt(5, NOW, sevenDaysLater)).toBe(
      new Date(NOW.getTime() + 48 * HOUR_MS).toISOString(),
    )

    const shortDeadline = new Date(NOW.getTime() + 12 * HOUR_MS).toISOString()
    expect(computeNextRetryAt(0, NOW, shortDeadline)).toBeNull()
  })

  it('schedules retries only for 131049 when enabled, non-US, and within deadline', () => {
    const deadline = new Date(NOW.getTime() + 72 * HOUR_MS).toISOString()

    expect(
      shouldSchedule131049Retry({
        failureCode: '131026',
        autoRetryEnabled: true,
        autoRetryUntil: deadline,
        recipientPhone: '+96594447272',
        now: NOW,
      }),
    ).toBeNull()

    expect(
      shouldSchedule131049Retry({
        failureCode: '131050',
        autoRetryEnabled: true,
        autoRetryUntil: deadline,
        recipientPhone: '+96594447272',
        now: NOW,
      }),
    ).toBeNull()

    expect(
      shouldSchedule131049Retry({
        failureCode: '131049',
        autoRetryEnabled: false,
        autoRetryUntil: deadline,
        recipientPhone: '+96594447272',
        now: NOW,
      }),
    ).toBeNull()

    expect(
      shouldSchedule131049Retry({
        failureCode: '131049',
        autoRetryEnabled: true,
        autoRetryUntil: deadline,
        recipientPhone: '+14155550123',
        now: NOW,
      }),
    ).toBeNull()

    expect(
      shouldSchedule131049Retry({
        failureCode: '131049',
        autoRetryEnabled: true,
        autoRetryUntil: new Date(NOW.getTime() - HOUR_MS).toISOString(),
        recipientPhone: '+96594447272',
        now: NOW,
      }),
    ).toBeNull()

    expect(
      shouldSchedule131049Retry({
        failureCode: '131049',
        autoRetryEnabled: true,
        autoRetryUntil: deadline,
        recipientPhone: '+96594447272',
        retryCount: 0,
        now: NOW,
      }),
    ).toBe(new Date(NOW.getTime() + 24 * HOUR_MS).toISOString())
  })
})

function makeMockDb(config: {
  candidates: Array<{
    id: string
    broadcast_id: string
    contact_id: string | null
    retry_count: number
  }>
  claimReturnsNull?: boolean
  broadcast?: Record<string, unknown> | null
  contact?: Record<string, unknown> | null
}) {
  const updates: Array<{ table: string; payload: Record<string, unknown> }> = []

  const db = {
    from(table: string) {
      let isUpdate = false
      let updatePayload: Record<string, unknown> = {}

      const resultForSingle = () => {
        if (isUpdate && table === 'broadcast_recipients') {
          if (config.claimReturnsNull) return { data: null, error: null }
          return { data: { id: config.candidates[0]?.id ?? 'rec-1' }, error: null }
        }
        if (table === 'broadcasts') return { data: config.broadcast ?? null, error: null }
        if (table === 'contacts') return { data: config.contact ?? null, error: null }
        if (table === 'message_templates') {
          return {
            data: {
              id: 'tpl-1',
              user_id: 'user-1',
              name: 'en_bp_offer',
              language: 'en',
              status: 'APPROVED',
              category: 'MARKETING',
              body_text: 'Hi {{1}}',
              header_type: null,
              buttons: [],
            },
            error: null,
          }
        }
        if (table === 'whatsapp_config') {
          return {
            data: { phone_number_id: 'phone-1', access_token: 'tok-1' },
            error: null,
          }
        }
        return { data: null, error: null }
      }

      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        lte: () => builder,
        or: () => builder,
        order: () => builder,
        limit: () => builder,
        update: (payload: Record<string, unknown>) => {
          isUpdate = true
          updatePayload = payload
          updates.push({ table, payload })
          return builder
        },
        maybeSingle: async () => resultForSingle(),
        then: (resolve: (value: unknown) => unknown) => {
          if (!isUpdate && table === 'broadcast_recipients') {
            return resolve({ data: config.candidates, error: null })
          }
          if (!isUpdate && table === 'contact_custom_values') {
            return resolve({ data: [], error: null })
          }
          return resolve({ data: updatePayload, error: null })
        },
      }
      return builder
    },
  }

  return { db: db as unknown as SupabaseClient, updates }
}

const BASE_BROADCAST = {
  id: 'bc-1',
  account_id: 'acc-1',
  whatsapp_config_id: 'cfg-1',
  template_name: 'en_bp_offer',
  template_language: 'en',
  template_variables: {
    variables: { '1': { type: 'field', value: 'name' } },
  },
  audience_filter: {},
  allow_service_recovery: false,
  auto_retry_131049: true,
  auto_retry_until: new Date(NOW.getTime() + 48 * HOUR_MS).toISOString(),
  status: 'failed',
  sent_at: null,
}

const BASE_CONTACT = {
  id: 'c-1',
  name: 'Hussein',
  phone: '+96594447272',
  email: null,
  company: null,
  marketing_opt_in: true,
  marketing_opt_out: false,
  unsubscribed_at: null,
  invalid_number: false,
  service_recovery: false,
}

beforeEach(() => {
  mocks.sendTemplateMessage.mockClear()
})

describe('processDueBroadcastRetries', () => {
  it('retries due 131049 recipient and marks it sent with incremented retry_count', async () => {
    const { db, updates } = makeMockDb({
      candidates: [{ id: 'rec-1', broadcast_id: 'bc-1', contact_id: 'c-1', retry_count: 0 }],
      broadcast: BASE_BROADCAST,
      contact: BASE_CONTACT,
    })

    const result = await processDueBroadcastRetries(db, { now: NOW })
    expect(result).toEqual({
      processed: 1,
      retried: 1,
      failed: 0,
      skipped: 0,
      expired: 0,
    })
    expect(mocks.sendTemplateMessage).toHaveBeenCalledTimes(1)
    expect(updates).toContainEqual(
      expect.objectContaining({
        table: 'broadcast_recipients',
        payload: expect.objectContaining({
          status: 'sent',
          whatsapp_message_id: 'wamid.retry.1',
          failure_code: null,
          error_message: null,
          retry_count: 1,
          next_retry_at: null,
        }),
      }),
    )
    expect(updates).toContainEqual(
      expect.objectContaining({
        table: 'broadcasts',
        payload: expect.objectContaining({ status: 'sent' }),
      }),
    )
  })

  it('skips opted-out contacts and clears retry schedule', async () => {
    const { db, updates } = makeMockDb({
      candidates: [{ id: 'rec-1', broadcast_id: 'bc-1', contact_id: 'c-1', retry_count: 0 }],
      broadcast: BASE_BROADCAST,
      contact: { ...BASE_CONTACT, marketing_opt_out: true },
    })

    const result = await processDueBroadcastRetries(db, { now: NOW })
    expect(result).toEqual({
      processed: 1,
      retried: 0,
      failed: 0,
      skipped: 1,
      expired: 0,
    })
    expect(mocks.sendTemplateMessage).not.toHaveBeenCalled()
    expect(updates).toContainEqual(
      expect.objectContaining({
        table: 'broadcast_recipients',
        payload: { next_retry_at: null, retry_claimed_at: null },
      }),
    )
  })

  it('expires retries past auto_retry_until deadline', async () => {
    const { db } = makeMockDb({
      candidates: [{ id: 'rec-1', broadcast_id: 'bc-1', contact_id: 'c-1', retry_count: 0 }],
      broadcast: {
        ...BASE_BROADCAST,
        auto_retry_until: new Date(NOW.getTime() - HOUR_MS).toISOString(),
      },
      contact: BASE_CONTACT,
    })

    const result = await processDueBroadcastRetries(db, { now: NOW })
    expect(result).toEqual({
      processed: 1,
      retried: 0,
      failed: 0,
      skipped: 0,
      expired: 1,
    })
    expect(mocks.sendTemplateMessage).not.toHaveBeenCalled()
  })

  it('respects atomic claim contention (does not send when unclaimed)', async () => {
    const { db } = makeMockDb({
      candidates: [{ id: 'rec-1', broadcast_id: 'bc-1', contact_id: 'c-1', retry_count: 0 }],
      claimReturnsNull: true,
      broadcast: BASE_BROADCAST,
      contact: BASE_CONTACT,
    })

    const result = await processDueBroadcastRetries(db, { now: NOW })
    expect(result).toEqual({
      processed: 0,
      retried: 0,
      failed: 0,
      skipped: 0,
      expired: 0,
    })
    expect(mocks.sendTemplateMessage).not.toHaveBeenCalled()
  })
})
