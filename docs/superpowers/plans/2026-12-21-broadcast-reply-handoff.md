# Broadcast Reply and Agent Handoff Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Persist complete Meta template definitions, send consent-safe idempotent broadcasts, attribute and route their replies exactly once, launch flows from automations, and notify responsible agents through WhatsApp and the CRM.

**Architecture:** Keep Meta credentials and all send/reply decisions server-side. Add pure normalization, eligibility, reply-attribution, routing, and handoff-summary modules with focused database adapters; integrate them into the existing broadcast core, flow engine, automation engine, and WhatsApp webhook. Use database unique keys for broadcast and inbound-message idempotency.

**Tech Stack:** Next.js 16 Route Handlers, React 19, TypeScript, Supabase/Postgres, Meta WhatsApp Cloud API, Vitest.

## Global Constraints

- Preserve existing changes in `src/lib/stores/adapters/zid.ts` and `src/lib/stores/adapters/zid.test.ts`.
- Do not commit, push, reset, or otherwise mutate Git history.
- Access tokens and Meta credentials remain server-side.
- Each inbound message has one primary route in this order: active flow, human-owned conversation, mapped broadcast reply, first-inbound automation, keyword automation, general fallback.
- Exclude contacts without marketing consent, opted-out/unsubscribed/invalid contacts, and service-recovery contacts unless the broadcast explicitly permits service-related messaging.
- Keep handoff WhatsApp summaries at approximately 500 characters or less; the CRM retains full history.
- Agent authentication is mandatory, with a safe post-login return to `/inbox?c=<conversation_uuid>`.
- Do not add a new frontend workflow; expose normalized data and backend behavior for the existing composer.

---

### Task 1: Complete template definitions and normalized parameters

**Files:**
- Create: `supabase/migrations/049_broadcast_reply_handoff.sql`
- Create: `src/lib/whatsapp/template-definition.ts`
- Create: `src/lib/whatsapp/template-definition.test.ts`
- Modify: `src/app/api/whatsapp/templates/sync/route.ts`
- Modify: `src/types/index.ts`

**Interfaces:**
- Produces: `normalizeTemplateDefinition(components: MetaTemplateComponent[]): NormalizedTemplateDefinition`.
- Produces: `NormalizedTemplateDefinition` with `header`, ordered `body_parameters`, `buttons`, `required_media_type`, and `dynamic_url_requirements`.
- Persists `message_templates.raw_components` and `message_templates.parameter_schema` as JSONB.

- [ ] **Step 1: Write failing normalization tests**

Cover positional and named body variables, required image headers, footer/raw JSON retention, static and dynamic URL buttons, quick-reply payloads, and deterministic ordering. Assert, for example, that `Hello {{customer_name}} / {{2}}` produces parameters in positions 1 and 2 and that an image header produces `{ type: 'image', required: true }`.

- [ ] **Step 2: Run the focused test and verify failure**

Run: `npm test -- --run src/lib/whatsapp/template-definition.test.ts`
Expected: FAIL because `template-definition.ts` does not exist.

- [ ] **Step 3: Implement the pure normalizer and sync persistence**

Parse variable tokens with the existing `extractVariableTokens` helper. Preserve every raw component, map button type/text/payload/URL structure, derive required media and dynamic URL flags, and store both the normalized schema and raw components during Meta sync. Extend `TemplateButton` quick replies with optional `payload` and `MessageTemplate` with optional `raw_components` and `parameter_schema`.

- [ ] **Step 4: Run focused tests**

Run: `npm test -- --run src/lib/whatsapp/template-definition.test.ts src/lib/whatsapp/template-components.test.ts src/lib/whatsapp/template-send-builder.test.ts`
Expected: PASS.

### Task 2: Consent-safe, idempotent broadcast creation and complete component delivery

**Files:**
- Create: `src/lib/whatsapp/broadcast-eligibility.ts`
- Create: `src/lib/whatsapp/broadcast-eligibility.test.ts`
- Modify: `supabase/migrations/049_broadcast_reply_handoff.sql`
- Modify: `src/lib/whatsapp/broadcast-core.ts`
- Modify: `src/lib/whatsapp/broadcast-core.test.ts`
- Modify: `src/app/api/v1/broadcasts/route.ts`
- Modify: `src/app/api/whatsapp/broadcast/route.ts`
- Modify: `src/hooks/use-broadcast-sending.ts`
- Modify: `src/types/index.ts`

**Interfaces:**
- Consumes: `MessageTemplate.parameter_schema` from Task 1.
- Produces: `getBroadcastEligibility(contact, options): { eligible: boolean; reason?: string }`.
- Produces: broadcast idempotency through `Idempotency-Key` or `idempotency_key`, scoped by account with a unique database index.
- Persists template ID, media reference, ordered body/button values, audience, creator, timestamps, default reply route, per-recipient failure details, and contact broadcast state.

- [ ] **Step 1: Write failing eligibility and validation tests**

Test opt-in required, opt-out/unsubscribe/invalid exclusions, service-recovery override only for non-marketing messages, exact approved-language matching, required media, ordered body values, and dynamic button values. Test that a repeated idempotency key returns the original broadcast without a second insert or delivery.

- [ ] **Step 2: Run focused tests and verify failure**

Run: `npm test -- --run src/lib/whatsapp/broadcast-eligibility.test.ts src/lib/whatsapp/broadcast-core.test.ts`
Expected: FAIL on the new eligibility/idempotency cases.

- [ ] **Step 3: Add schema and server-side enforcement**

Add contact fields `marketing_opt_in`, `marketing_opt_out`, `unsubscribed_at`, `invalid_number`, `service_recovery`, `last_broadcast_id`, `last_broadcast_template`, `last_broadcast_at`, and `last_broadcast_recipient_id`. Add broadcast/recipient fields required by the spec and indexes for idempotency and reply lookup. Re-check eligibility server-side even when the browser resolved the audience. Require an exact `APPROVED` template row and selected language; do not silently fall back to another language. Use `buildSendComponents` with persisted media/body/button parameters and store Meta failure codes separately from messages.

- [ ] **Step 4: Generate one submission key in the dashboard hook**

Use `crypto.randomUUID()` once per `createAndSendBroadcast` invocation, save it on the broadcast, and pass it with each send submission. Include the broadcast ID so a retry reconciles recipient rows instead of creating another broadcast.

- [ ] **Step 5: Run focused tests**

Run: `npm test -- --run src/lib/whatsapp/broadcast-eligibility.test.ts src/lib/whatsapp/broadcast-core.test.ts src/hooks/use-broadcast-sending.test.ts`
Expected: PASS. If the hook has no existing test file, add one for key reuse and ordered variable resolution.

### Task 3: Inbound idempotency and broadcast-reply attribution

**Files:**
- Create: `src/lib/whatsapp/broadcast-replies.ts`
- Create: `src/lib/whatsapp/broadcast-replies.test.ts`
- Create: `src/lib/whatsapp/inbound-receipts.ts`
- Create: `src/lib/whatsapp/inbound-receipts.test.ts`
- Modify: `supabase/migrations/049_broadcast_reply_handoff.sql`
- Modify: `src/lib/webhooks/events.ts`

**Interfaces:**
- Produces: `claimInboundMessage(db, accountId, metaMessageId): Promise<boolean>` using a unique `(account_id, meta_message_id)` receipt.
- Produces: `resolveBroadcastReply(input): Promise<BroadcastReplyMatch | null>`; explicit `context.id` wins, otherwise only the latest eligible recipient inside the configured attribution window is considered.
- Produces: `broadcast_reply_received` internal event with broadcast/recipient/contact/conversation/template/reply IDs and text.

- [ ] **Step 1: Write failing attribution and receipt tests**

Cover explicit outbound-message context, latest eligible fallback, expired attribution, already-replied/failed recipients, ordinary text and quick replies, and duplicate Meta message IDs. Assert that an unrelated old broadcast is not selected.

- [ ] **Step 2: Run focused tests and verify failure**

Run: `npm test -- --run src/lib/whatsapp/broadcast-replies.test.ts src/lib/whatsapp/inbound-receipts.test.ts`
Expected: FAIL because the services do not exist.

- [ ] **Step 3: Implement receipts, attribution, recipient updates, and event persistence**

Create `whatsapp_inbound_receipts` and `internal_events` tables. Store routing decisions and reply payloads on recipients; update contact last-broadcast state. Keep credentials out of event payloads. Add `broadcast_reply_received` to the outbound webhook vocabulary and deliver the documented JSON shape.

- [ ] **Step 4: Run focused tests**

Run: `npm test -- --run src/lib/whatsapp/broadcast-replies.test.ts src/lib/whatsapp/inbound-receipts.test.ts src/lib/webhooks/deliver.test.ts`
Expected: PASS.

### Task 4: Single-primary-route webhook and explicit flow start service

**Files:**
- Create: `src/lib/whatsapp/inbound-routing.ts`
- Create: `src/lib/whatsapp/inbound-routing.test.ts`
- Modify: `src/app/api/whatsapp/webhook/route.ts`
- Modify: `src/lib/flows/engine.ts`
- Modify: `src/lib/flows/types.ts`

**Interfaces:**
- Consumes: Task 3 `BroadcastReplyMatch` and receipt claim.
- Produces: `startFlowForContact(...)` with `source: 'broadcast_reply'`, initial vars, entry-node override, and active-run no-restart behavior.
- Produces: persisted routing decisions `active_flow`, `human`, `broadcast_reply`, `first_inbound_message`, `keyword_automation`, and `general_fallback`.

- [ ] **Step 1: Write failing route-priority tests**

Exercise every priority pair, especially active flow before broadcast, human before broadcast, broadcast before first-inbound, first-inbound before keyword, and exactly one fallback. Test that a broadcast flow start preserves language, offer, button payload, broadcast ID, and recipient ID.

- [ ] **Step 2: Run focused tests and verify failure**

Run: `npm test -- --run src/lib/whatsapp/inbound-routing.test.ts src/lib/flows/engine.test.ts`
Expected: FAIL on the new route/start cases.

- [ ] **Step 3: Integrate the router and explicit flow starter**

Claim the Meta inbound ID before side effects. Continue an existing active run first; when a human owns the thread, store the inbound and attribution but do not restart automation. Route recognized broadcast replies to their selected flow/automation, open/reuse the existing conversation, mark replied, and emit the internal event. Only unmatched messages proceed to first-inbound, keyword, then existing cart/handoff/AI fallback. Record the selected route in the receipt.

- [ ] **Step 4: Run focused tests**

Run: `npm test -- --run src/lib/whatsapp/inbound-routing.test.ts src/lib/whatsapp/template-webhook.test.ts src/lib/flows/engine.test.ts`
Expected: PASS.

### Task 5: Automation `start_flow` action

**Files:**
- Modify: `src/types/index.ts`
- Modify: `src/lib/automations/engine.ts`
- Modify: `src/lib/api/v1/automations.ts`
- Modify: `src/lib/api/v1/automations.test.ts`
- Modify: `src/lib/automations/engine.test.ts`

**Interfaces:**
- Consumes: Task 4 `startFlowForContact`.
- Adds: `StartFlowStepConfig { flow_id: string; entry_node_id?: string }` and `AutomationStepType` member `start_flow`.

- [ ] **Step 1: Write failing action tests**

Assert missing flow/contact validation, account scoping, no restart of an active flow, entry-node override, context propagation, and `broadcast_reply` execution source.

- [ ] **Step 2: Run focused tests and verify failure**

Run: `npm test -- --run src/lib/automations/engine.test.ts src/lib/api/v1/automations.test.ts`
Expected: FAIL because `start_flow` is not handled.

- [ ] **Step 3: Implement the action**

Resolve `flow_id` and optional `entry_node_id`, call the explicit flow starter in the current conversation, pass known context values, and record the selected flow/run in the automation step log. Do not restart when an active run exists.

- [ ] **Step 4: Run focused tests**

Run: `npm test -- --run src/lib/automations/engine.test.ts src/lib/api/v1/automations.test.ts src/lib/flows/engine.test.ts`
Expected: PASS.

### Task 6: Deterministic agent handoff summary and authenticated conversation link

**Files:**
- Create: `src/lib/handoff/summary.ts`
- Create: `src/lib/handoff/summary.test.ts`
- Create: `src/lib/handoff/agent-notification.ts`
- Create: `src/lib/handoff/agent-notification.test.ts`
- Modify: `supabase/migrations/049_broadcast_reply_handoff.sql`
- Modify: `src/lib/flows/engine.ts`
- Modify: `src/middleware.ts`
- Modify: `src/middleware.test.ts`
- Modify: `src/app/(auth)/login/page.tsx`
- Modify: `src/types/index.ts`

**Interfaces:**
- Produces: `buildHandoffSummary(input): string` with deterministic ordering and a 500-character cap.
- Produces: `notifyAgentOfHandoff(...)` returning stored delivery state without throwing away the persistent CRM notification.
- Persists `profiles.notification_phone` and `agent_handoff_notifications` delivery attempts/results.

- [ ] **Step 1: Write failing summary, delivery, and deep-link tests**

Test included customer/language/category/preferences/order/return/tags/conversation URL fields, deterministic truncation, assigned-agent selection, missing phone/template, Meta failure logging, retry idempotency, persistent CRM fallback, safe `next` paths, and rejection of external return URLs.

- [ ] **Step 2: Run focused tests and verify failure**

Run: `npm test -- --run src/lib/handoff/summary.test.ts src/lib/handoff/agent-notification.test.ts src/middleware.test.ts`
Expected: FAIL because the handoff services do not exist and return-path handling is absent.

- [ ] **Step 3: Implement handoff notification and safe login return**

Build the summary from contact, flow vars, order details, and tags. Resolve the assigned agent or configured responsible agent, create the CRM notification first, then send approved `bp_agent_handoff_en` using the conversation UUID as the dynamic URL parameter. Store Meta message ID or failure and retry through a stable notification idempotency key. Link to `/inbox?c=<uuid>`. Middleware redirects logged-out agents to `/login?next=<encoded-path>` and login returns only to a validated local inbox path.

- [ ] **Step 4: Run focused tests**

Run: `npm test -- --run src/lib/handoff/summary.test.ts src/lib/handoff/agent-notification.test.ts src/middleware.test.ts src/lib/flows/engine.test.ts`
Expected: PASS.

### Task 7: Full verification and deployment checklist

**Files:**
- Verify all files above; no feature files created in this task.

- [ ] **Step 1: Run the complete automated suite**

Run: `npm test -- --run`
Expected: all tests PASS.

- [ ] **Step 2: Run static checks**

Run: `npm run typecheck`
Expected: exit 0.

Run: `npx eslint` on every created/modified TypeScript file.
Expected: no new errors; report any pre-existing errors separately with file and line.

- [ ] **Step 3: Verify migration structure without applying it to production**

Inspect `049_broadcast_reply_handoff.sql` for unique idempotency indexes, foreign keys, RLS, service-role-only internal tables, and reply lookup indexes. Do not claim the live migration was applied unless it was actually run against Supabase.

- [ ] **Step 4: Report the deployment boundary**

List the migration to apply, required approved `bp_agent_handoff_en` template and agent notification phone configuration, and live Meta tests still requiring real credentials. Do not claim live WhatsApp delivery or Meta webhook execution was verified by unit tests.
