# Meta Catalog Bidirectional Sync Design

Date: 2026-12-16
Status: Approved design, pending written-spec review

## Problem

Prima CRM currently supports only Prima-to-Meta catalog synchronization. A brand with an existing Meta Commerce catalog cannot import that catalog into Prima. In the pilot account, Meta contains 25 products while Prima contains none, and the existing **Sync Products to Meta** button cannot close that gap.

## Goals

- Preserve manual Prima-to-Meta uploads.
- Add an explicit admin-triggered Meta-to-Prima import for each linked catalog.
- Make repeated imports and uploads reuse product identity rather than create duplicates.
- Update matching Prima products, create missing products, and never delete Prima-only products.
- Report per-run outcomes and actionable configuration or permission errors.
- Verify behavior with regression tests before testing against the real 25-product catalog.

## Non-goals

- Automatic, scheduled, or continuous two-way synchronization.
- Automatic deletion or archiving when a product disappears from either system.
- Conflict detection based on modification timestamps.
- Merging Meta product groups or variants into Prima variant objects.
- Simultaneous associations between one Prima product and multiple Meta catalogs.
- CSV-based Meta import changes.

## Chosen approach

Use two explicit controls in **Settings → WhatsApp** for each WhatsApp configuration with a Meta Catalog ID:

- **Import from Meta**: Meta → Prima.
- **Upload Products to Meta**: Prima → Meta.

Each button runs independently, has its own pending state, and is disabled while its request is running. The upload button replaces the current ambiguous **Sync Products to Meta** label without removing its functionality.

## Architecture

### Meta API client

Add a catalog-read helper to `src/lib/whatsapp/meta-api.ts`.

The helper requests `GET /{catalog_id}/products` with the existing server-side decrypted access token and only the fields needed by the import:

- `id`
- `retailer_id`
- `name`
- `description`
- `price`
- `sale_price`
- `currency`
- `image_url`
- `additional_image_urls`
- `availability`
- `inventory`
- `category`

It uses a page size of 100 and requests the next page only when **both** `paging.next` is present and `paging.cursors.after` is non-empty (constructing the request URL from `META_API_BASE` with the `after` query parameter and `Authorization: Bearer` header rather than following `paging.next` verbatim). Because Meta frequently includes `paging.cursors.after` on the final page when `paging.next` is absent, stopping on a missing `paging.next` avoids spurious extra requests. It does not send tokens to the browser or log them. Repeated cursors, malformed page responses, and exceeding 1,000 pages (100,000 retrieved items at the requested page size) fail the read rather than loop indefinitely. The entire remote catalog is read before any database writes, so a failed page cannot produce a partial import based on an incomplete remote snapshot.

The existing upload helper retains its current catalog-upsert behavior for unlinked products. When a Prima product already has a Meta product ID for the selected catalog, the upload updates that Meta product directly via `POST /{meta_product_id}` (omitting `retailer_id` from the update payload) instead of attempting to recreate it. If Meta rejects the direct update because the remote `meta_product_id` was deleted/not found or because the catalog is locked by an external Meta data source (e.g., an automated e-commerce feed), it is reported clearly as a per-item failure rather than silently creating a duplicate.

### Import endpoint

Add `POST /api/catalog/import/meta` with the same authentication, account scoping, rate limiting, optional `config_id`, catalog resolution, and token-decryption behavior as the existing upload endpoint.

Only admin and owner roles may import. The server resolves the selected WhatsApp configuration within the caller's account and requires its `meta_catalog_id`. Missing configuration, token-decryption errors, Meta permission failures, and upstream API errors return actionable JSON errors.

After reading all remote products, the endpoint loads only the caller's Prima products and processes each valid Meta item sequentially. A database failure for one item does not undo earlier successful writes or prevent later items from being attempted.

### Product identity and migration

Add a migration (`047_*`, following `046_conversation_handling_mode.sql`) with these nullable text columns on `catalog_products`:

- `meta_product_id`: Meta's product-item ID.
- `meta_retailer_id`: the catalog-scoped retailer/content ID.
- `meta_catalog_id`: the catalog to which those identifiers belong.

Add partial unique indexes on:

- `(account_id, meta_catalog_id, meta_product_id)` where all three values are non-null.
- `(account_id, meta_catalog_id, meta_retailer_id)` where all three values are non-null.

Also update the `CatalogProduct` TypeScript type (`src/types/index.ts`) to include `meta_product_id`, `meta_retailer_id`, `meta_catalog_id`, and `sale_price`.

Existing Zid/store identity columns remain unchanged. Existing products have null Meta identifiers until a successful import match or upload supplies them. The feature tracks one Meta catalog association per Prima product; uploading a product to a different catalog replaces that product's stored Meta association.

### Import matching

For each Meta item, matching occurs within the current Prima account in this order:

1. Exact stored Meta product ID within the selected Meta catalog.
2. Exact stored Meta retailer ID within the selected Meta catalog. For legacy uploads, a Meta retailer ID equal to the Prima product UUID also counts as a retailer-ID match.
3. Exact trimmed SKU, but only when exactly one eligible Prima product has that SKU.

An SKU candidate already linked to a conflicting Meta product or catalog is not eligible. If multiple eligible Prima rows share the SKU, the item is skipped as ambiguous rather than updating an arbitrary row.

If no match exists, create a new Prima product. Repeated Meta product IDs are processed once. A repeated retailer ID associated with a different Meta product ID is skipped as conflicting. No import operation deletes a Prima row.

### Field mapping

| Meta value | Prima value |
| --- | --- |
| `retailer_id` | `sku` and `meta_retailer_id` |
| `name` | `name` |
| `description` | `description` |
| Formatted `price`, such as `19.99 USD` | Major-unit numeric `price` and uppercase `currency` |
| Formatted `sale_price` | Major-unit numeric `sale_price`; missing value becomes null |
| Separate `currency`, when present | Overrides the currency parsed from the price string after normalization |
| `image_url` | Cover `image_url` and first entry in `images` |
| `additional_image_urls` | Remaining `images` entries, excluding duplicates |
| Non-negative `inventory` | Decimal string `quantity` |
| Missing inventory with `availability = out of stock` | `quantity = "0"` |
| Missing inventory otherwise | `quantity = "Infinite"` |
| `category` | Single-entry `categories`, or an empty array when absent |
| Presence in the Meta catalog | `is_active = true` |
| Successful import time | `meta_synced_at` |

Price parsing accepts Meta's formatted major-unit strings—including currency codes (`"19.99 USD"`), currency symbols (`"$19.99"`, `"KD 12.500"`), and comma thousands separators (`"1,250.00 SAR"`)—as well as numeric major-unit values, rejects non-finite or negative values, and never treats a formatted major-unit price as minor units. Unambiguous local aliases such as `KD` and `د.ك` resolve to `KWD`; ambiguous symbols such as `$` do not guess a currency and instead rely on the explicit or default currency. Sale-price currency comes from its own formatted value or the separate `currency` field (with the separate `currency` field taking precedence over any currency parsed from the price string), then falls back to the main price currency. If neither Meta value supplies a valid three-letter currency code or recognized alias, the import uses the account's default currency. Prima's existing `numeric(12,2)` storage remains unchanged, so imported values with more than two decimal places follow existing database rounding behavior. Upload converts Prima major units to Meta minor units using the resolved ISO currency's exponent (for example, 100 for USD, 1,000 for KWD, and 1 for JPY), rather than assuming 100 for every currency.

A valid import requires a non-empty Meta product ID, retailer ID, name, and valid non-negative price. Items missing these requirements are skipped with a reason.

For matched products, Meta replaces the mapped fields above, except when a match occurs via legacy Prima UUID (`meta.retailer_id === existing.id`), in which case `meta_retailer_id` is recorded without overwriting an existing non-empty Prima `sku`. Prima-only fields such as cost, weight, tags, variants, creator, and sort order are preserved. New products receive empty variants and tags, numeric defaults required by the schema, and deterministic sort order based on their import position.

### Upload identity preservation

For each active Prima product selected for upload:

1. Use its stored `meta_retailer_id` when present **for the selected catalog** (`meta_catalog_id === selectedCatalogId`); otherwise retain the existing behavior of using the Prima UUID (`product.id`) as `retailer_id`.
2. If a `meta_product_id` is stored for the selected catalog, update that product directly (`POST /{meta_product_id}`, omitting `retailer_id` from the payload). Otherwise use the existing catalog product-upsert request.
3. After Meta accepts the product, save the retailer ID, selected catalog ID, returned Meta product ID when supplied, and synchronization timestamp on the Prima row.

A Meta success followed by a local identity-save failure is reported explicitly because retrying without that saved identity could duplicate the remote product. Stale/deleted remote `meta_product_id` errors or external Meta data-source ownership errors are reported explicitly as per-item upload failures without silently creating duplicates. Existing per-product upload failures remain isolated and are included in the response summary.

### Native WhatsApp product messages

Add one shared batch resolver that accepts the account ID, target Meta catalog ID, and ordered Prima product IDs. It fetches only matching products within the account and returns identifiers in the original order, using each product's `meta_retailer_id` only when its `meta_catalog_id` equals the target catalog and otherwise falling back to the input Prima UUID. Unknown input IDs remain unchanged for backward compatibility. The resolver performs one batch product query per message rather than one query per product.

Outbound native single-product and multi-product messages (`src/lib/whatsapp/send-message.ts` and `engineSendProduct` in `src/lib/flows/meta-send.ts`, used by the inbox product picker, `src/lib/ai/auto-reply.ts`, and `src/lib/ai/cart-intent.ts`) must use this resolver before calling Meta. This ensures interactive product cards sent for Meta-imported products reference the real `retailer_id` in Meta Commerce Manager while preserving legacy behavior.

## Responses and user feedback

A completed import returns `success`, `total`, `created`, `updated`, `skipped`, `failed`, and a bounded list of item-level reasons. The counts have these meanings:

- `created`: a new Prima row was inserted.
- `updated`: an existing Prima row was matched and updated.
- `skipped`: a remote item was invalid, ambiguous, or conflicting and was not written.
- `failed`: a valid item encountered a database write error.

A completed upload retains `success`, `synced`, `failed`, `total`, and bounded errors. Empty imports and empty uploads succeed with zero counts and an informational message.

The UI displays count-based success, partial-success, or informational toasts. Detailed reasons remain bounded so a large catalog cannot create an unbounded response or toast.

## Security and tenancy

- Both directions require admin or owner privileges.
- Every configuration and product query is scoped to the caller's account.
- Meta tokens are decrypted and used only on the server.
- Tokens and authorization headers are never returned to the client or written to logs.
- Existing admin-action rate limiting applies to both directions.
- Meta errors are surfaced without exposing credentials.

## Error handling

- Missing catalog ID: direct the user to the WhatsApp catalog settings.
- Missing or unauthorized catalog access: explain that the token must be allowed to read/manage the selected catalog and that the Meta system user must have catalog access; preserve Meta's safe error detail.
- Invalid token or decryption failure: return a configuration error before any product write.
- Pagination failure: abort before database writes.
- Invalid item: skip it and include its identifier and reason in the bounded details.
- Database item failure: count it as failed and continue.
- Repeated or conflicting remote identifiers: skip rather than overwrite an arbitrary product.

## Testing

Write failing regression tests before implementation for:

- Meta list requests, authorization, requested fields, and cursor pagination (including stopping cleanly when `paging.next` is absent even if `paging.cursors.after` is present).
- Empty pages, malformed responses, repeated pagination cursors, and max-page cap.
- Formatted (currency codes, symbols, aliases, comma thousands separators) and numeric price parsing, sale prices, currency fallback, USD/KWD/JPY minor-unit conversion, inventory, images, and invalid items.
- Admin authorization, account scoping, missing catalog configuration, and token failures.
- Matching by Meta product ID, stored retailer ID, legacy Prima UUID retailer ID (preserving an existing non-empty `sku`), and unique SKU.
- Ambiguous and conflicting SKU matches.
- Creation, updates, repeat imports, duplicate remote identities, and preservation of Prima-only products and fields.
- Partial database failures and accurate outcome counts.
- Upload retailer-ID reuse scoped to the selected catalog, direct updates by Meta product ID (omitting `retailer_id`), stale-ID/ownership error reporting, and local identity persistence.
- Native WhatsApp product-card and product-list sends resolving `meta_retailer_id` for the target catalog and falling back to Prima UUID (`id`) for legacy products.
- UI request direction, selected `config_id`, pending states, and result messaging through manual browser validation; no new component-test dependency is introduced.

Run focused tests, the complete test suite, TypeScript checking, and focused linting. Do not claim the production build or real Meta import is verified unless those checks actually run successfully.

## Acceptance criteria

- A brand with products only in Meta can click **Import from Meta** and see those products in Prima without CSV conversion.
- Repeating the import updates the same rows and does not increase the product count.
- A brand with products only in Prima can upload them using **Upload Products to Meta**.
- Uploading an imported product updates its original Meta item rather than creating a second item.
- Native WhatsApp product cards and lists resolve imported products' `meta_retailer_id` (falling back to Prima UUID for legacy products) so cards send without Meta catalog mismatches.
- Prima-only products are never deleted by either operation.
- The 25-product pilot catalog produces 25 created Prima products if Meta returns 25 valid items and all database writes succeed; any other result must be explained by the returned counts and item reasons.
