import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { decrypt } from '@/lib/whatsapp/encryption';
import {
  enrichMetaOrder,
  resolveMetaOrderProducts,
  resolveUnresolvedOrderFromMeta,
  type MetaOrderData,
} from '@/lib/whatsapp/meta-order';

function bad(msg: string) {
  return NextResponse.json({ error: msg }, { status: 400 });
}

/**
 * GET /api/carts?contact_id=…
 *
 * Returns the open cart (with items) for a given contact.
 * Returns 404 if no open cart exists.
 * Any account member can read.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await getCurrentAccount();

    const { searchParams } = new URL(request.url);
    const contactId = searchParams.get('contact_id');
    if (!contactId) return bad("'contact_id' query param is required");

    const { data: cart, error } = await supabase
      .from('whatsapp_carts')
      .select(`
        id, status, checkout_note, store_order_id, confirmed_at, created_at, updated_at,
        meta_message_id, meta_catalog_id,
        conversation_id,
        contact:contacts(id, name, phone),
        items:whatsapp_cart_items(
          id, product_id, product_name, product_price, variant_label, quantity, created_at,
          product_retailer_id, currency
        )
      `)
      .eq('account_id', accountId)
      .eq('contact_id', contactId)
      .eq('status', 'open')
      .maybeSingle();

    if (error) {
      console.error('[carts GET] fetch error:', error);
      return NextResponse.json({ error: 'Failed to load cart' }, { status: 500 });
    }
    if (!cart) {
      return NextResponse.json({ error: 'No open cart' }, { status: 404 });
    }

    // Retroactively resolve raw retailer IDs (e.g. UUIDs) and attach thumbnails on already-saved open carts.
    const items = Array.isArray(cart.items) ? cart.items : [];
    const lookupIds = items
      .map((item) => item.product_retailer_id || item.product_id)
      .filter((id): id is string => Boolean(id));

    if (lookupIds.length > 0) {
      try {
        const products = await resolveMetaOrderProducts(supabase, {
          accountId,
          catalogId: cart.meta_catalog_id,
          retailerIds: lookupIds,
        });

        let orderSnapshot: MetaOrderData = {
          catalog_id: cart.meta_catalog_id || '',
          currency: items[0]?.currency || 'SAR',
          total: 0,
          product_items: items.map((item) => ({
            product_retailer_id: item.product_retailer_id || item.product_id || '',
            product_id: item.product_id,
            product_name: item.product_name,
            quantity: item.quantity,
            item_price: Number(item.product_price) || 0,
            currency: item.currency || 'SAR',
          })),
        };

        if (products.length > 0) {
          orderSnapshot = enrichMetaOrder(orderSnapshot, products);
        }

        const stillUnresolved = orderSnapshot.product_items.some(
          (i) => !i.product_id && i.product_retailer_id && i.product_name === i.product_retailer_id,
        );

        if (stillUnresolved && cart.meta_catalog_id) {
          const admin = supabaseAdmin();
          const { data: configs } = await admin
            .from('whatsapp_config')
            .select('access_token, meta_catalog_id, is_default')
            .eq('account_id', accountId)
            .order('is_default', { ascending: false });
          const cfg =
            configs?.find((c) => c.meta_catalog_id === cart.meta_catalog_id) ??
            configs?.[0];
          if (cfg?.access_token) {
            try {
              const token = decrypt(cfg.access_token);
              orderSnapshot = await resolveUnresolvedOrderFromMeta(orderSnapshot, token);
            } catch (decErr) {
              console.warn('[carts GET] could not decrypt access token for Meta fallback:', decErr);
            }
          }
        }

        const updatedItems = items.map((item, idx) => {
          const enriched = orderSnapshot.product_items[idx];
          return {
            ...item,
            product_id: enriched?.product_id ?? item.product_id,
            product_name: enriched?.product_name ?? item.product_name,
            image_url: enriched?.image_url ?? null,
          };
        });

        // Best-effort persist newly resolved product names back onto whatsapp_cart_items.
        const admin = supabaseAdmin();
        for (let idx = 0; idx < items.length; idx++) {
          const before = items[idx];
          const after = updatedItems[idx];
          const nameChanged =
            before.product_retailer_id &&
            before.product_name === before.product_retailer_id &&
            after.product_name !== before.product_name;
          const idChanged = !before.product_id && Boolean(after.product_id);
          if (nameChanged || idChanged) {
            void admin
              .from('whatsapp_cart_items')
              .update({
                product_name: after.product_name,
                ...(after.product_id ? { product_id: after.product_id } : {}),
              })
              .eq('id', before.id)
              .then(({ error: updErr }) => {
                if (updErr) console.warn('[carts GET] failed to persist resolved item name:', updErr.message);
              });
          }
        }

        cart.items = updatedItems;
      } catch (resolveErr) {
        console.warn('[carts GET] retroactive product-name resolution failed:', resolveErr);
      }
    }

    return NextResponse.json({ cart });
  } catch (err) {
    return toErrorResponse(err);
  }
}

/**
 * POST /api/carts
 *
 * Get or create the open cart for a contact.
 * Returns the existing open cart if one exists, otherwise creates one.
 * Agent+ required (the cart-intent bot creates carts).
 *
 * Body: { contact_id, conversation_id? }
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await getCurrentAccount();

    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return bad('Invalid JSON body');
    }

    const contactId = typeof body.contact_id === 'string' ? body.contact_id : null;
    if (!contactId) return bad("'contact_id' is required");

    const conversationId =
      typeof body.conversation_id === 'string' ? body.conversation_id : null;

    // Check for existing open cart.
    const { data: existing } = await supabase
      .from('whatsapp_carts')
      .select(`
        id, status, checkout_note, store_order_id, confirmed_at, created_at, updated_at,
        meta_message_id, meta_catalog_id,
        conversation_id,
        contact:contacts(id, name, phone),
        items:whatsapp_cart_items(
          id, product_id, product_name, product_price, variant_label, quantity, created_at,
          product_retailer_id, currency
        )
      `)
      .eq('account_id', accountId)
      .eq('contact_id', contactId)
      .eq('status', 'open')
      .maybeSingle();

    if (existing) {
      // Update conversation_id if provided and different.
      if (conversationId && existing.conversation_id !== conversationId) {
        await supabase
          .from('whatsapp_carts')
          .update({ conversation_id: conversationId })
          .eq('id', existing.id);
      }
      return NextResponse.json({ cart: existing, created: false });
    }

    // Create a new open cart.
    const { data: cart, error } = await supabase
      .from('whatsapp_carts')
      .insert({
        account_id: accountId,
        contact_id: contactId,
        conversation_id: conversationId,
        status: 'open',
      })
      .select(`
        id, status, checkout_note, store_order_id, confirmed_at, created_at, updated_at,
        meta_message_id, meta_catalog_id,
        conversation_id,
        contact:contacts(id, name, phone),
        items:whatsapp_cart_items(
          id, product_id, product_name, product_price, variant_label, quantity, created_at,
          product_retailer_id, currency
        )
      `)
      .single();

    if (error || !cart) {
      console.error('[carts POST] insert error:', error);
      return NextResponse.json({ error: 'Failed to create cart' }, { status: 500 });
    }

    return NextResponse.json({ cart, created: true }, { status: 201 });
  } catch (err) {
    return toErrorResponse(err);
  }
}
