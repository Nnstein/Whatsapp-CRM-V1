import { describe, it, expect } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createBroadcast, BroadcastError } from './broadcast-core';

// These assertions all fire in the pure validation prologue, before
// any Supabase call — a bare stub is enough.
const db = {} as SupabaseClient;

describe('createBroadcast validation', () => {
  it('rejects a missing template_name', async () => {
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: '',
        recipients: [{ to: '+14155550123' }],
      })
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
  });

  it('rejects an empty recipient list', async () => {
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: 'promo',
        recipients: [],
      })
    ).rejects.toBeInstanceOf(BroadcastError);
  });

  it('rejects more than 1000 recipients', async () => {
    const recipients = Array.from({ length: 1001 }, () => ({
      to: '+14155550123',
    }));
    await expect(
      createBroadcast(db, 'acc', 'user', { templateName: 'promo', recipients })
    ).rejects.toMatchObject({ status: 400 });
  });

  it('returns an existing broadcast for a repeated idempotency key', async () => {
    const maybeSingle = async () => ({
      data: {
        id: 'broadcast-existing',
        whatsapp_config_id: 'config-1',
        template_name: 'promo',
        template_language: 'en_US',
      },
      error: null,
    })
    const eq = () => ({ eq, maybeSingle })
    const idempotencyDb = {
      from: (table: string) => {
        if (table !== 'broadcasts') throw new Error(`Unexpected table ${table}`)
        return { select: () => ({ eq }) }
      },
    } as unknown as SupabaseClient

    const result = await createBroadcast(idempotencyDb, 'acc', 'user', {
      templateName: 'promo',
      recipients: [{ to: '+14155550123' }],
      idempotencyKey: 'submission-123',
    })

    expect(result).toMatchObject({
      broadcastId: 'broadcast-existing',
      duplicate: true,
      planned: [],
    })
  })
});
