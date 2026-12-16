import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const { sendSingleProduct, sendProductList, resolveMetaProductRetailerIds, supabaseAdmin } = vi.hoisted(() => ({
  sendSingleProduct: vi.fn(async (_args: Record<string, unknown>) => ({ messageId: 'wamid-product' })),
  sendProductList: vi.fn(async (_args: { sections: Array<{ productRetailerIds: string[] }> }) => ({ messageId: 'wamid-list' })),
  resolveMetaProductRetailerIds: vi.fn(async () => ['meta-sku-1']),
  supabaseAdmin: vi.fn(),
}));

vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendSingleProduct,
  sendProductList,
  sendTextMessage: vi.fn(),
  sendTemplateMessage: vi.fn(),
  sendMediaMessage: vi.fn(),
  sendInteractiveButtons: vi.fn(),
  sendInteractiveList: vi.fn(),
}));
vi.mock('@/lib/catalog/meta-retailer-ids', () => ({ resolveMetaProductRetailerIds }));
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: vi.fn(() => 'plain-token'), encrypt: vi.fn(() => 'encrypted'), isLegacyFormat: vi.fn(() => false),
}));
vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin }));

function makeDb() {
  return {
    from(table: string) {
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      for (const method of ['select', 'eq', 'in', 'limit', 'update', 'insert']) builder[method] = vi.fn(chain);
      builder.single = vi.fn(async () => {
        if (table === 'conversations') {
          return {
            data: {
              id: 'conv-1', account_id: 'account-1', contact_id: 'contact-1', whatsapp_config_id: 'cfg-1',
              contact: { id: 'contact-1', phone: '+15551234567' },
            },
            error: null,
          };
        }
        if (table === 'messages') return { data: { id: 'message-1' }, error: null };
        return { data: null, error: null };
      });
      builder.maybeSingle = vi.fn(async () => {
        if (table === 'contacts') return { data: { id: 'contact-1', phone: '+15551234567' }, error: null };
        if (table === 'conversations') return { data: { whatsapp_config_id: 'cfg-1' }, error: null };
        if (table === 'whatsapp_config') {
          return {
            data: {
              id: 'cfg-1', account_id: 'account-1', phone_number_id: 'phone-1',
              access_token: 'encrypted', meta_catalog_id: 'catalog-1',
            },
            error: null,
          };
        }
        return { data: null, error: null };
      });
      builder.then = (resolve: (value: unknown) => unknown) => resolve({ data: null, error: null });
      return builder;
    },
  };
}

import { sendMessageToConversation } from './send-message';
import { engineSendProduct } from '@/lib/flows/meta-send';

describe('native Meta product messaging identity', () => {
  beforeEach(() => {
    const db = makeDb();
    supabaseAdmin.mockReturnValue(db);
    resolveMetaProductRetailerIds.mockClear();
    sendSingleProduct.mockClear();
    sendProductList.mockClear();
  });

  it('dashboard product sends use the resolved retailer ID', async () => {
    await sendMessageToConversation(makeDb() as unknown as SupabaseClient, 'account-1', {
      conversationId: 'conv-1', messageType: 'product', productIds: ['local-1'],
    });
    expect(resolveMetaProductRetailerIds).toHaveBeenCalledWith(expect.anything(), {
      accountId: 'account-1', catalogId: 'catalog-1', productIds: ['local-1'],
    });
    expect(sendSingleProduct.mock.calls[0][0]).toMatchObject({
      catalogId: 'catalog-1', productRetailerId: 'meta-sku-1',
    });
    expect(resolveMetaProductRetailerIds).toHaveBeenCalledTimes(1);
  });

  it('bot product sends use the same resolver before calling Meta', async () => {
    await engineSendProduct({
      accountId: 'account-1', conversationId: 'conv-1', contactId: 'contact-1',
      productIds: ['local-1'], metaCatalogId: 'catalog-1',
    });
    expect(resolveMetaProductRetailerIds).toHaveBeenCalledWith(expect.anything(), {
      accountId: 'account-1', catalogId: 'catalog-1', productIds: ['local-1'],
    });
    expect(sendSingleProduct.mock.calls[0][0]).toMatchObject({
      catalogId: 'catalog-1', productRetailerId: 'meta-sku-1',
    });
    expect(resolveMetaProductRetailerIds).toHaveBeenCalledTimes(1);
  });

  it('product-list sends preserve resolved Meta order', async () => {
    resolveMetaProductRetailerIds.mockResolvedValueOnce(['meta-sku-1', 'meta-sku-2']);
    await engineSendProduct({
      accountId: 'account-1', conversationId: 'conv-1', contactId: 'contact-1',
      productIds: ['local-1', 'local-2'], metaCatalogId: 'catalog-1',
    });
    expect(sendProductList.mock.calls[0][0].sections[0].productRetailerIds)
      .toEqual(['meta-sku-1', 'meta-sku-2']);
    expect(sendSingleProduct).not.toHaveBeenCalled();
    expect(resolveMetaProductRetailerIds).toHaveBeenCalledTimes(1);
  });
});
