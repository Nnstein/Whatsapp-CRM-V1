import { describe, expect, it } from 'vitest';
import { buildConsentUpdate, getContactConsentStatus } from './consent';

describe('getContactConsentStatus', () => {
  it('returns Invalid number with highest priority', () => {
    expect(
      getContactConsentStatus({
        marketing_opt_in: true,
        marketing_opt_out: true,
        unsubscribed_at: '2026-12-01T00:00:00Z',
        service_recovery: true,
        invalid_number: true,
      }),
    ).toEqual({ label: 'Invalid number', tone: 'red', eligible: false });
  });

  it('returns Opted out when marketing_opt_out is true', () => {
    expect(
      getContactConsentStatus({
        marketing_opt_in: true,
        marketing_opt_out: true,
      }),
    ).toEqual({ label: 'Opted out', tone: 'red', eligible: false });
  });

  it('returns Unsubscribed when unsubscribed_at is set', () => {
    expect(
      getContactConsentStatus({
        marketing_opt_in: true,
        unsubscribed_at: '2026-12-01T00:00:00Z',
      }),
    ).toEqual({ label: 'Unsubscribed', tone: 'red', eligible: false });
  });

  it('returns Service recovery when service_recovery is true', () => {
    expect(
      getContactConsentStatus({
        marketing_opt_in: true,
        service_recovery: true,
      }),
    ).toEqual({ label: 'Service recovery', tone: 'amber', eligible: false });
  });

  it('returns Opted in when marketing_opt_in is true with no suppressions', () => {
    expect(
      getContactConsentStatus({
        marketing_opt_in: true,
        marketing_opt_out: false,
        unsubscribed_at: null,
        invalid_number: false,
        service_recovery: false,
      }),
    ).toEqual({ label: 'Opted in', tone: 'emerald', eligible: true });
  });

  it('returns No opt-in by default', () => {
    expect(getContactConsentStatus({})).toEqual({
      label: 'No opt-in',
      tone: 'muted',
      eligible: false,
    });
  });
});

describe('buildConsentUpdate', () => {
  const fixedNow = '2026-12-24T10:00:00.000Z';

  it('clears marketing_opt_in and sets unsubscribed_at when opting out', () => {
    expect(
      buildConsentUpdate({
        marketing_opt_in: true,
        marketing_opt_out: true,
        service_recovery: true,
        invalid_number: false,
        now: fixedNow,
      }),
    ).toEqual({
      marketing_opt_in: false,
      marketing_opt_out: true,
      unsubscribed_at: fixedNow,
      service_recovery: true,
      invalid_number: false,
    });
  });

  it('preserves an existing unsubscribed_at timestamp when already opted out', () => {
    expect(
      buildConsentUpdate({
        marketing_opt_in: false,
        marketing_opt_out: true,
        existingUnsubscribedAt: '2026-12-01T00:00:00.000Z',
        now: fixedNow,
      }).unsubscribed_at,
    ).toBe('2026-12-01T00:00:00.000Z');
  });

  it('clears marketing_opt_out and unsubscribed_at when re-opting in', () => {
    expect(
      buildConsentUpdate({
        marketing_opt_in: true,
        marketing_opt_out: false,
        existingUnsubscribedAt: '2026-12-01T00:00:00.000Z',
        now: fixedNow,
      }),
    ).toEqual({
      marketing_opt_in: true,
      marketing_opt_out: false,
      unsubscribed_at: null,
      service_recovery: false,
      invalid_number: false,
    });
  });

  it('preserves existingUnsubscribedAt when neither opted in nor opted out', () => {
    expect(
      buildConsentUpdate({
        marketing_opt_in: false,
        marketing_opt_out: false,
        existingUnsubscribedAt: '2026-12-01T00:00:00.000Z',
        now: fixedNow,
      }),
    ).toEqual({
      marketing_opt_in: false,
      marketing_opt_out: false,
      unsubscribed_at: '2026-12-01T00:00:00.000Z',
      service_recovery: false,
      invalid_number: false,
    });
  });
});
