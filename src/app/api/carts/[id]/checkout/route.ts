import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { engineSendText } from '@/lib/flows/meta-send';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { getStoreCheckoutUrl } from '@/lib/stores/checkout-url';
import { getPaymentLink } from '@/lib/payments/payment-link';
import { decrypt } from '@/lib/whatsapp/encryption';
import {
  enrichMetaOrder,
  formatMetaMoney,
  resolveMetaOrderProducts,
  resolveUnresolvedOrderFromMeta,
  type MetaOrderData,
} from '@/lib/whatsapp/meta-order';

function bad(msg: string) {
  return NextResponse.json({ error: msg }, { status: 400 });
}

/**
 * POST /api/carts/[id]/checkout
 *
 * Sends a payment instruction message to the customer via WhatsApp,
 * then marks the cart as 'checkout_sent'.
 *
 * The message body is the account's `payment_instructions` template
 * (editable in Settings → Catalog), prefixed with a cart summary.
 * The caller may override the payment note for this specific checkout.
 *
 * Body: { conversation_id, payment_note? }
 *
 * Agent+ required.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id: cartId } = await context.params;
    const { supabase, accountId, userId } = await getCurrentAccount();

    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return bad('Invalid JSON body');
    }

    const conversationId = typeof body.conversation_id === 'string' ? body.conversation_id : null;
    if (!conversationId) return bad("'conversation_id' is required");

    // Load cart with items.
    const { data: cart, error: cartErr } = await supabase
      .from('whatsapp_carts')
      .select(`
        id, status, account_id, contact_id, conversation_id, meta_catalog_id,
        items:whatsapp_cart_items(
          id, product_id, product_name, product_price, variant_label, quantity,
          product_retailer_id, currency
        )
      `)
      .eq('id', cartId)
      .eq('account_id', accountId)
      .maybeSingle();

    if (cartErr || !cart) return NextResponse.json({ error: 'Cart not found' }, { status: 404 });
    if (cart.status !== 'open') {
      return NextResponse.json({ error: 'Cart is no longer open' }, { status: 409 });
    }

    let items = (cart.items ?? []) as Array<{
      id: string;
      product_id: string | null;
      product_name: string;
      product_price: number;
      variant_label: string | null;
      quantity: number;
      product_retailer_id: string | null;
      currency: string | null;
    }>;

    if (items.length === 0) {
      return bad('Cart is empty — add items before checking out');
    }

    // Load account payment instructions (and contact for context).
    const db = supabaseAdmin();
    const { data: accountRow } = await db
      .from('accounts')
      .select('payment_instructions, default_currency')
      .eq('id', accountId)
      .maybeSingle();

    const paymentNote =
      typeof body.payment_note === 'string'
        ? body.payment_note.trim()
        : (accountRow?.payment_instructions?.trim() ?? '');

    const defaultCurrency = accountRow?.default_currency ?? 'SAR';
    const currency = items[0]?.currency || defaultCurrency;

    // Best-effort resolve raw retailer IDs before formatting the customer summary.
    const unresolvedIds = items
      .filter(
        (item) =>
          !item.product_id &&
          item.product_retailer_id &&
          item.product_name === item.product_retailer_id,
      )
      .map((item) => item.product_retailer_id as string);

    if (unresolvedIds.length > 0) {
      try {
        let orderSnapshot: MetaOrderData = {
          catalog_id: cart.meta_catalog_id || '',
          currency,
          total: 0,
          product_items: items.map((item) => ({
            product_retailer_id: item.product_retailer_id || '',
            product_id: item.product_id,
            product_name: item.product_name,
            quantity: item.quantity,
            item_price: Number(item.product_price) || 0,
            currency: item.currency || currency,
          })),
        };
        const products = await resolveMetaOrderProducts(db, {
          accountId,
          catalogId: cart.meta_catalog_id,
          retailerIds: unresolvedIds,
        });
        if (products.length > 0) {
          orderSnapshot = enrichMetaOrder(orderSnapshot, products);
        }
        if (
          cart.meta_catalog_id &&
          orderSnapshot.product_items.some(
            (i) => !i.product_id && i.product_retailer_id && i.product_name === i.product_retailer_id,
          )
        ) {
          const { data: configs } = await db
            .from('whatsapp_config')
            .select('access_token, meta_catalog_id, is_default')
            .eq('account_id', accountId)
            .order('is_default', { ascending: false });
          const cfg =
            configs?.find((c) => c.meta_catalog_id === cart.meta_catalog_id) ??
            configs?.[0];
          if (cfg?.access_token) {
            try {
              orderSnapshot = await resolveUnresolvedOrderFromMeta(
                orderSnapshot,
                decrypt(cfg.access_token),
              );
            } catch (decErr) {
              console.warn('[cart checkout] could not decrypt token for Meta fallback:', decErr);
            }
          }
        }
        items = items.map((item, idx) => ({
          ...item,
          product_id: orderSnapshot.product_items[idx]?.product_id ?? item.product_id,
          product_name: orderSnapshot.product_items[idx]?.product_name ?? item.product_name,
        }));
      } catch (resErr) {
        console.warn('[cart checkout] product name resolution failed:', resErr);
      }
    }

    // Build the cart summary with currency-aware formatting (e.g. KWD 3 decimals).
    const lines = items
      .map((item) => {
        const variant = item.variant_label ? ` (${item.variant_label})` : '';
        const itemCurrency = item.currency || currency;
        const subtotal = formatMetaMoney(item.product_price * item.quantity, itemCurrency);
        return `• ${item.product_name}${variant} × ${item.quantity} — ${subtotal}`;
      })
      .join('\n');

    const totalNum = items.reduce((sum, item) => sum + item.product_price * item.quantity, 0);
    const total = totalNum.toFixed(2);
    const formattedTotal = formatMetaMoney(totalNum, currency);

    // Load contact info for customer name / phone on payment gateway.
    const { data: contact } = await db
      .from('contacts')
      .select('id, name, phone, email')
      .eq('id', cart.contact_id)
      .maybeSingle();

    const appUrl =
      process.env.APP_URL?.replace(/\/$/, '') ??
      (request.headers.get('x-forwarded-host')
        ? `https://${request.headers.get('x-forwarded-host')}`
        : new URL(request.url).origin);

    // 1. In-chat payment gateway link (MyFatoorah, Hesabe, etc.)
    const paymentLink = await getPaymentLink(
      db,
      accountId,
      { items, total: parseFloat(total), currency },
      cartId,
      contact ?? { id: cart.contact_id },
      conversationId,
      appUrl,
    );

    // 2. Store checkout URL fallback if no payment link
    const checkout = !paymentLink
      ? await getStoreCheckoutUrl(db, accountId, {
          items,
          total: parseFloat(total),
          currency,
        })
      : null;

    const payUrl = paymentLink?.url ?? checkout?.url ?? null;

    const message = [
      '🛒 *Your order summary:*',
      lines,
      `\n*Total: ${formattedTotal}*`,
      payUrl ? `\n🔗 *Pay securely online:*\n${payUrl}` : '',
      !payUrl && paymentNote ? `\n💳 *Payment:*\n${paymentNote}` : '',
      "\nThank you for your order! We'll confirm once payment is received. 🙏",
    ]
      .filter(Boolean)
      .join('\n');

    // Send via WhatsApp.
    await engineSendText({
      accountId,
      userId,
      conversationId,
      contactId: cart.contact_id,
      text: message,
    });

    // Mark cart as checkout_sent.
    const { error: updateErr } = await supabase
      .from('whatsapp_carts')
      .update({
        status: 'checkout_sent',
        checkout_note: paymentNote || null,
        conversation_id: conversationId,
        store_checkout_url: payUrl,
        store_connection_id: checkout?.connectionId ?? null,
      })
      .eq('id', cartId);

    if (updateErr) {
      console.error('[cart checkout] status update error:', updateErr);
      // Message was sent — don't return 500, just log.
    }

    return NextResponse.json({
      ok: true,
      message_sent: message,
      cart_id: cartId,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
