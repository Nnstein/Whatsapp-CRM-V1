export interface BroadcastContactEligibility {
  marketing_opt_in?: boolean | null
  marketing_opt_out?: boolean | null
  unsubscribed_at?: string | null
  invalid_number?: boolean | null
  service_recovery?: boolean | null
}

export interface BroadcastEligibilityOptions {
  category:
    | 'Marketing'
    | 'Utility'
    | 'Authentication'
    | 'MARKETING'
    | 'UTILITY'
    | 'AUTHENTICATION'
    | string
  allowServiceRecovery?: boolean
}

/** Server-side suppression rules applied after every audience resolution. */
export function getBroadcastEligibility(
  contact: BroadcastContactEligibility,
  options: BroadcastEligibilityOptions,
): { eligible: boolean; reason?: string } {
  const isMarketing = options.category.toLowerCase() === 'marketing'
  if (isMarketing && !contact.marketing_opt_in) return { eligible: false, reason: 'marketing_consent_required' }
  if (contact.marketing_opt_out) return { eligible: false, reason: 'marketing_opted_out' }
  if (contact.unsubscribed_at) return { eligible: false, reason: 'unsubscribed' }
  if (contact.invalid_number) return { eligible: false, reason: 'invalid_number' }
  if (
    contact.service_recovery &&
    !(options.allowServiceRecovery && !isMarketing)
  ) {
    return { eligible: false, reason: 'service_recovery' }
  }
  return { eligible: true }
}
