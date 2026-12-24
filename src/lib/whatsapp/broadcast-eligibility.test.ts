import { describe, expect, it } from 'vitest'

import { getBroadcastEligibility } from './broadcast-eligibility'

const eligible = {
  marketing_opt_in: true,
  marketing_opt_out: false,
  unsubscribed_at: null,
  invalid_number: false,
  service_recovery: false,
}

describe('getBroadcastEligibility', () => {
  it('requires explicit marketing consent', () => {
    expect(getBroadcastEligibility({ ...eligible, marketing_opt_in: false }, { category: 'Marketing' }))
      .toEqual({ eligible: false, reason: 'marketing_consent_required' })
  })

  it('requires explicit marketing consent for uppercase MARKETING category', () => {
    expect(getBroadcastEligibility({ ...eligible, marketing_opt_in: false }, { category: 'MARKETING' }))
      .toEqual({ eligible: false, reason: 'marketing_consent_required' })
  })

  it('allows Utility and Authentication templates without marketing opt-in', () => {
    expect(getBroadcastEligibility({ ...eligible, marketing_opt_in: false }, { category: 'Utility' }))
      .toEqual({ eligible: true })
    expect(getBroadcastEligibility({ ...eligible, marketing_opt_in: false }, { category: 'Authentication' }))
      .toEqual({ eligible: true })
  })

  it.each([
    [{ marketing_opt_out: true }, 'marketing_opted_out'],
    [{ unsubscribed_at: '2026-12-21T00:00:00Z' }, 'unsubscribed'],
    [{ invalid_number: true }, 'invalid_number'],
  ])('excludes suppressed contacts', (override, reason) => {
    expect(getBroadcastEligibility({ ...eligible, ...override }, { category: 'Utility' }))
      .toEqual({ eligible: false, reason })
  })

  it('excludes service recovery contacts from ordinary broadcasts', () => {
    expect(getBroadcastEligibility(
      { ...eligible, service_recovery: true },
      { category: 'Utility' },
    )).toEqual({ eligible: false, reason: 'service_recovery' })
  })

  it('allows an approved service-related utility message', () => {
    expect(getBroadcastEligibility(
      { ...eligible, service_recovery: true },
      { category: 'Utility', allowServiceRecovery: true },
    )).toEqual({ eligible: true })
  })

  it('never allows the service-recovery override for marketing', () => {
    expect(getBroadcastEligibility(
      { ...eligible, service_recovery: true },
      { category: 'Marketing', allowServiceRecovery: true },
    )).toEqual({ eligible: false, reason: 'service_recovery' })
    expect(getBroadcastEligibility(
      { ...eligible, service_recovery: true },
      { category: 'MARKETING', allowServiceRecovery: true },
    )).toEqual({ eligible: false, reason: 'service_recovery' })
  })
})
