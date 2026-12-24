import type { Contact } from '@/types';

export type ConsentBadgeTone = 'emerald' | 'red' | 'amber' | 'muted';

export interface ContactConsentSummary {
  label: string;
  tone: ConsentBadgeTone;
  eligible: boolean;
}

export const CONSENT_BADGE_CLASSES: Record<ConsentBadgeTone, string> = {
  emerald: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400',
  red: 'bg-red-500/15 text-red-700 dark:text-red-400',
  amber: 'bg-amber-500/15 text-amber-700 dark:text-amber-400',
  muted: 'bg-muted text-muted-foreground',
};

type ConsentFields = Pick<
  Contact,
  | 'marketing_opt_in'
  | 'marketing_opt_out'
  | 'unsubscribed_at'
  | 'invalid_number'
  | 'service_recovery'
>;

export function getContactConsentStatus(contact: ConsentFields): ContactConsentSummary {
  if (contact.invalid_number) {
    return { label: 'Invalid number', tone: 'red', eligible: false };
  }
  if (contact.marketing_opt_out) {
    return { label: 'Opted out', tone: 'red', eligible: false };
  }
  if (contact.unsubscribed_at) {
    return { label: 'Unsubscribed', tone: 'red', eligible: false };
  }
  if (contact.service_recovery) {
    return { label: 'Service recovery', tone: 'amber', eligible: false };
  }
  if (contact.marketing_opt_in) {
    return { label: 'Opted in', tone: 'emerald', eligible: true };
  }
  return { label: 'No opt-in', tone: 'muted', eligible: false };
}

export interface ConsentUpdateInput {
  marketing_opt_in: boolean;
  marketing_opt_out?: boolean;
  service_recovery?: boolean;
  invalid_number?: boolean;
  existingUnsubscribedAt?: string | null;
  now?: string;
}

export interface ConsentUpdatePayload {
  marketing_opt_in: boolean;
  marketing_opt_out: boolean;
  unsubscribed_at: string | null;
  service_recovery: boolean;
  invalid_number: boolean;
}

export function buildConsentUpdate(input: ConsentUpdateInput): ConsentUpdatePayload {
  const timestamp = input.now ?? new Date().toISOString();
  if (input.marketing_opt_out) {
    return {
      marketing_opt_in: false,
      marketing_opt_out: true,
      unsubscribed_at: input.existingUnsubscribedAt ?? timestamp,
      service_recovery: Boolean(input.service_recovery),
      invalid_number: Boolean(input.invalid_number),
    };
  }
  if (input.marketing_opt_in) {
    return {
      marketing_opt_in: true,
      marketing_opt_out: false,
      unsubscribed_at: null,
      service_recovery: Boolean(input.service_recovery),
      invalid_number: Boolean(input.invalid_number),
    };
  }
  return {
    marketing_opt_in: false,
    marketing_opt_out: false,
    unsubscribed_at: input.existingUnsubscribedAt ?? null,
    service_recovery: Boolean(input.service_recovery),
    invalid_number: Boolean(input.invalid_number),
  };
}
