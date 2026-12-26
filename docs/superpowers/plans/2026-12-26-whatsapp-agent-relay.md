# WhatsApp Agent Relay — Implementation Plan

**Goal:** Replace Prima's one-way WhatsApp handoff alert with a two-way middleman relay so designated agents handle handed-off customers directly from their own WhatsApp while Prima keeps one uncluttered inbox thread as system of record.

**Spec:** [2026-12-26-whatsapp-agent-relay-design.md](file:///c:/Users/Nnstein's%20PC/Desktop/bellapierre/whatsapp%20automation/wacrm/docs/superpowers/specs/2026-12-26-whatsapp-agent-relay-design.md)

## Overview

- **Step 1:** Migration `054_agent_whatsapp_relay.sql` (`agent_relay_sessions`, `agent_whatsapp_windows`, `messages.relay_session_id`, `messages.error_message`, trigger guard on `notify_conversation_handoff`, transactional RPCs), shared types, `InboundRoute` update, `relay-types.ts`, and relay summary builders.
- **Step 2:** Extend `sendMediaMessage` in `src/lib/whatsapp/meta-api.ts` to accept `{ mediaId }` as well as `{ link }`.
- **Step 3:** Implement `src/lib/handoff/relay-service.ts` (`startRelayHandoff`, `endRelaySession`, `flushPendingCustomerMessages`, `handleRelayStatusUpdate`).
- **Step 4:** Implement `src/lib/handoff/relay-router.ts` (`refreshAgentWindowIfKnownAgent`, `tryHandleAgentInboundMessage`, `tryHandleCustomerRelayMessage`, `tryForwardCustomerReaction`).
- **Step 5:** Wire `flow-handoff.ts`, `handoff-intent.ts`, `auto-reply.ts`, and `src/app/api/whatsapp/webhook/route.ts`.
- **Step 6:** Add `POST /api/conversations/[id]/relay/takeover` and `POST /api/account/handoff-settings/template`; simplify `GET /api/account/handoff-settings` and `POST /api/account/handoff-settings/test`.
- **Step 7:** Add `src/lib/handoff/relay-ui.ts`, subscribe `use-realtime.ts` to `agent_relay_sessions`, and update Inbox (`page.tsx`, `conversation-list.tsx`, `message-bubble.tsx`, `message-thread.tsx`, `contact-sidebar.tsx`).
- **Step 8:** Simplify `src/components/settings/handoff-settings.tsx` and run full `npm test`, `npm run typecheck`, and `npm run lint`.
