# WhatsApp Agent Relay — Design

Date: 2026-12-26
Status: Draft, awaiting approval

## 1. Intent

Prima is about a simple CRM. Today's agent handoff is a one-way alert: a template with a summary and an "Open conversation" link is sent to the agent, plus topic/language routing, a delivery log, CRM notifications and template configuration. The agent still has to open Prima to reply. That is the opposite of simple.

The new handoff makes Prima a **middleman**. When a customer needs a human, Prima sends the designated agent a summary on the agent's own WhatsApp. The agent then chats in their normal WhatsApp as if talking to the customer. Prima relays both ways, sending the agent's replies to the customer from the store's business number and recording everything in the one customer thread in the Prima inbox.

```
Customer WhatsApp  <->  Store business number  <->  Prima relay  <->  Agent's personal WhatsApp
                                                      |
                                                Prima inbox (record)
```

## 2. Goals

- The agent never needs to open Prima, click a link, log in, or press "accept" (except the one-tap case in §5.3, which Meta forces).
- One agent handles one customer at a time; others queue behind them (FIFO).
- The Prima inbox stays uncluttered: one clean customer thread, one status, one summary.
- All automation (flows, keyword automations, broadcast-reply routing, cart intent, handoff intent, AI reply) is silent for a customer while their relay is queued or live.

## 3. Non-goals

- Multiple simultaneous customers per agent in one WhatsApp chat (no `#code` prefixes, no reply-quote routing).
- Agent-side commands beyond `/end`.
- AI rewriting/translating relayed messages. Relay is verbatim.
- Group chats, reactions relay, location/contacts/stickers relay (see §6.4).

## 4. Anti-goals (failure even if it "works")

- The inbox shows the same handoff info in multiple places, or shows delivery-log noise when nothing failed.
- The agent's own number becomes a "customer" contact or triggers flows/AI.
- A message is silently lost (either direction).
- The relay sends a marketing template to dodge the customer's 24h window.

## 5. Behaviour

### 5.1 Who triggers a handoff

All existing handoff entry points funnel into **one** function, `startRelayHandoff(...)`:

- Flow `handoff` node (currently `notifyFlowHandoff` in `src/lib/handoff/flow-handoff.ts`).
- AI auto-reply emitting `[[HANDOFF]]` (`src/lib/ai/auto-reply.ts`).
- Deterministic "speak to a human" intent (`src/lib/ai/handoff-intent.ts`).

Agent resolution: an already-assigned agent (the override currently in `flow-handoff.ts`), then `resolveHandoffAssignee` (topic rule, language rule, default agent). Note: today only the flow path resolves/assigns an agent; the AI `[[HANDOFF]]` path (`auto-reply.ts`) and the intent path (`handoff-intent.ts`) only flip to human and call `create_handoff_notification`. Wiring them into the relay is **new behaviour**; for those paths, topic/language come from the contact's `language` and the triggering message text. If no agent resolves, or the resolved agent has no valid WhatsApp number, or the relay is switched off: fall back to today's CRM-only behaviour (conversation becomes human, an in-app notification for admins) and the sidebar shows the reason. No relay session is created.

### 5.2 States

A relay session has these states:

| State | Meaning | Shown in inbox as |
|---|---|---|
| `queued` | Agent is busy with another customer. | "Queued for Sara · 2nd" |
| `awaiting_start` | Summary template sent; agent's 24h window was closed, waiting for the "Start chat" tap. Occupies the agent. | "With Sara on WhatsApp" (same as active; the waiting detail only shows in the sidebar) |
| `active` | Messages relay both ways. | "With Sara on WhatsApp" |
| `ended` | Finished (by `/end`, by Take over in Prima, or by admin). | nothing (badge gone) |

Invariants (enforced in DB):
- At most one session in `active` or `awaiting_start` per (account, agent).
- At most one open (`queued`/`awaiting_start`/`active`) session per conversation. A second handoff trigger on the same conversation is a no-op.

### 5.3 Starting

On `startRelayHandoff`:

1. Conversation → `handling_mode = 'human'`, `assigned_agent_id = agent`. Any active flow run for that conversation is ended (it does not resume later).
2. If the agent already has an `active`/`awaiting_start` session, the new one is `queued`, and the **customer** receives a short message: "Thanks! An agent will be with you shortly." (en/ar/hi by contact language, reusing the existing copy in `handoff-intent.ts`). Nothing is sent to the agent yet.

   **One customer message only (designer's call):** the existing confirmation that `dispatchHandoffIntent` sends today is replaced by this relay-owned message, so the customer never gets two. A flow `handoff` node's own configured message (if the flow author added one) is left alone, and in that case the relay does not send its own copy.
3. Otherwise, the agent becomes occupied with this session:
   - **Agent's 24h window open** (agent messaged the store number within the last 24h): send the summary as a normal free-form text and go straight to `active`. No tap needed.
   - **Agent's window closed:** send the summary as the approved relay template with a **Start chat** quick-reply button and go to `awaiting_start`. The customer also gets the "agent will be with you shortly" message, since the agent may take a while to tap.
4. When the agent taps **Start chat**: Prima checks the button reply's `context.id` matches this session's summary message ID (old buttons for other customers are ignored with a short "That chat is no longer waiting" reply). The session becomes `active`. Customer messages that arrived while waiting are forwarded in order. The agent gets: "Connected. Reply here to message the customer. Send /end when finished."

When a summary is sent free-form (window open), it ends with the same "Reply here to message the customer. Send /end when finished." line.

**Summary content**: reuse `buildHandoffSummary` (customer name and phone, language, product, support category, preferences, order/return/damage details, tags), plus the last ~5 customer/bot messages as short quoted lines. Drop the deep link from the free-form version; the template keeps only what Meta's template allows.

### 5.4 Relaying

**Identifying agent messages.** In the webhook, after `claimInboundMessage` and *before* `findOrCreateContact`, Prima checks whether the sender's normalized phone equals the `agent_phone` of an open session (`awaiting_start` or `active`) on the same account and WhatsApp config. If so, it's an agent message and never creates a contact, conversation, flow run, automation or AI reply.

**Designer's call:** a known agent number with **no** open session is treated as a normal customer (so owners/staff can still test flows, AI and broadcasts from their own phone). The agent window record (`agent_whatsapp_windows`) is still refreshed for any inbound message from a number that matches a `profiles.notification_phone` in the account.

**Agent → customer** (session `active`):
- `/end` (trimmed, case-insensitive) is a command, not relayed. See §5.5.
- Text and media (image, video, audio, document) are sent to the customer through the store number, re-using the inbound Meta media ID where possible (no re-hosting).
- Stored in the customer's conversation as an outgoing message: `sender_type = 'agent'`, `sender_id = agent`, `relay_session_id = session`, Meta outbound ID. The inbox renders it as a normal outgoing bubble with a faint caption "via WhatsApp · Sara".
- If the customer's 24h window is closed, nothing is sent. The agent is told: "The customer's 24-hour window has closed. They need to message again before you can reply." Prima stores the attempt as a failed outgoing message (visible in the thread with the existing failed style).
- Agent messages in `awaiting_start` (agent typed instead of tapping): treat as starting the chat. The session becomes active and the message is relayed. (This is fine because the agent's message itself reopens their window.)

**Customer → agent** (session `active` or `awaiting_start`):
- Saved once in the conversation exactly as today (unread count, window expiry, etc.).
- If `active`: forwarded to the agent verbatim (text or media). Each forwarded customer message is prefixed with nothing. The agent's chat reads like a chat with the customer.
- If `awaiting_start` or `queued`: held (just stored in the CRM) and flushed in order when the session becomes active.
- All further routing stops for this message (no flows, broadcast reply, keyword, cart, handoff intent, AI).

**Agent window expiry mid-relay.** Every agent message refreshes `agent_whatsapp_windows.window_expires_at` (+24h). If a customer message must be forwarded and the agent window has closed, the session moves to `awaiting_start`, the message is held, and the relay template is sent again (same Start chat flow).

### 5.5 Ending

Three ways:

1. **Agent sends `/end`.** Session → `ended`. Agent gets "Chat ended." The next queued customer (oldest first) is started per §5.3 step 3. If none, the confirmation says "Chat ended. No customers waiting."
2. **Take over in Prima.** Anyone with inbox access clicks **Take over** in the thread. Session → `ended`. The agent gets "This chat was taken over in Prima." and the next queued customer is started. The conversation stays `human`, assigned to the person who took over, and they reply from the normal inbox composer.
3. **Queued customer handled elsewhere.** If someone takes over a *queued* conversation in Prima, its session just ends; the agent is never notified.

On end via `/end`: return the conversation fully to AI. That means `handling_mode = 'ai'`, `ai_autoreply_disabled = false`, `assigned_agent_id = null`, and `status` back to its normal open value (reuse whatever the Inbox AI toggle does today in `inbox/page.tsx` / `inbox/handling-mode.ts`, including the reply-budget reset), so the next customer message goes through normal routing. The customer is **not** sent any closing message. (The agent can say goodbye themselves.)

### 5.6 Failures

- Duplicate webhook deliveries are already suppressed by `claimInboundMessage`; relay does not double-send.
- Any failed relay send (either direction) is stored on that message with the Meta error and shown in the thread using the existing failed-message style. No separate delivery log UI.
- If the summary send fails, either synchronously or later via a `failed` status webhook for `summary_message_id` (e.g. 131047, 131026, 131049): the session goes to `ended` with `end_reason = 'summary_failed'`, the conversation stays human-owned but `assigned_agent_id` is **explicitly cleared**, an in-app `conversation_handoff` notification is created, and the sidebar shows "Couldn't reach Sara on WhatsApp: <error>". The queue moves on. If the late failure was 131047 (agent window actually closed, so Prima's window record was wrong), retry once as the template instead of ending. This requires `handleStatusUpdate` to look up relay sessions by `summary_message_id`.
- Late `failed` statuses on relayed messages (either direction) mark that message bubble failed in the thread and send a short notice to the sending side when that side is the agent ("Couldn't deliver your last message to the customer: <reason>"). No session transition.
- Unsupported inbound types (location, contacts, sticker, reaction) are stored in the CRM as today; the other side gets a short note "[Customer sent a location. View it in Prima.]" / "[Agent sent an unsupported message.]".
- Meta API calls happen outside DB locks. Ambiguous network failures are not blindly retried.

## 6. Inbox UI (the uncluttered part)

Replace today's handoff summary strip (`message-thread.tsx` ~L1319) and the WhatsApp-status card in the sidebar (`contact-sidebar.tsx` ~L366) with:

- **Conversation list:** a small headset icon on rows where the conversation has an open relay session. No text badge.
- **Thread header:** one status chip: "With Sara on WhatsApp" or "Queued for Sara · 2nd". Nothing else is added to the header.
- **Messages:** agent-relayed messages are normal outgoing bubbles plus a faint caption "via WhatsApp · Sara".
- **Composer:** while a session is `active`/`awaiting_start`, the composer area becomes a single line, "Sara is replying from WhatsApp", plus a **Take over** button. While `queued`: "Queued for Sara", plus **Take over**. The existing AI/Human toggle and assign control are hidden (not disabled-with-tooltip) while a session is open.
- **Sidebar:** the handoff summary appears here once, under the customer details. A one-line status shows only for problems (summary failed, agent window waiting for tap: "Waiting for Sara to tap Start chat").
- Mobile drawer: same sidebar content, no extra banner.

## 7. Settings (Handoff section)

Reduce `handoff-settings.tsx` to:

1. **WhatsApp relay** on/off.
2. **Default agent** (select).
3. **Agent WhatsApp numbers**: list of members with their `notification_phone` (existing field).
4. **Relay template** status: Approved / Pending / Missing, with a **Create template** button that submits Prima's fixed template to Meta. No template-name/language pickers.
5. **Send test**: sends a test summary to the chosen agent number (template or free-form per window).
6. **Advanced routing** (collapsed): existing language and topic assignment rules, unchanged.

The relay template is fixed by Prima: name `prima_agent_relay`, requested category UTILITY, language `en`, one quick-reply button "Start chat". The body has fixed text around one variable (Meta rejects a body that starts or ends with a variable), e.g. "New customer waiting: {{1}}. Tap Start chat to reply." The variable is a compact **single-line** summary (name · phone · topic · product; no newlines, tabs or 4+ spaces, per Meta error 132018). The full summary is sent as a free-form message immediately after the tap. Settings shows the real Meta status and category; Meta may re-categorise it as MARKETING, which is shown honestly, not hidden.

## 8. Data model

New migration `054_agent_whatsapp_relay.sql`:

**`agent_relay_sessions`**
- `id`, `account_id`, `conversation_id`, `whatsapp_config_id`, `agent_user_id`
- `agent_phone` (normalized snapshot)
- `status` (`queued` | `awaiting_start` | `active` | `ended`)
- `summary_text`, `summary_message_id` (Meta ID of the template/free-form summary)
- `queued_at`, `started_at`, `ended_at`, `end_reason` (`agent_end` | `taken_over` | `summary_failed` | `admin`)
- `created_at`, `updated_at`
- Partial unique index: one `active`/`awaiting_start` per (account_id, agent_user_id).
- Partial unique index: one open session per conversation_id.
- Index for lookup by (account_id, agent_phone) where open; index (account_id, agent_user_id, queued_at) where queued.
- RLS: account members can select; writes server-side only.

**`agent_relay_agents`** is NOT needed. The agent window expiry is per agent phone, per WhatsApp config: store it in a small table `agent_whatsapp_windows (account_id, whatsapp_config_id, agent_phone, window_expires_at)`, updated on every inbound message from a known agent number (with or without a session).

**`messages`**: add nullable `relay_session_id uuid`. Reuse the existing `sender_id` column (001_initial_schema.sql) for the agent's user ID; do not add a new one. Relay delivery status lives on the message row's existing `status`; if no error column exists on `messages` after checking later migrations, add a nullable `error_message text`. No separate deliveries table.

**Concurrency**: implement as Postgres RPCs that lock per (account, agent):
- `relay_create_handoff(account, conversation, agent, ...)` → returns the session and whether to send summary or queue.
- `relay_start(session, summary_message_id)` / `relay_activate(...)`.
- `relay_end_and_next(session, reason)` → ends and returns the next queued session to start (if any).

## 9. What gets removed

- The deep-link "Open conversation" alert flow and its template (`bp_agent_handoff_en`) as the primary path.
- `agent_handoff_notifications` reads in the inbox (`message-thread.tsx`, `contact-sidebar.tsx`). The table is left in place (no destructive migration); new code stops writing to it.
- The handoff summary strip and the WhatsApp-status card in the thread/sidebar.
- Template name/language pickers and the "conversation-link test" in settings.
- `conversation_handoff` in-app notifications are kept **only** for the fallback case (no agent / no number / relay off).

## 10. Code touch points

New (`src/lib/handoff/`): `relay-service.ts` (start/end/queue lifecycle), `relay-router.ts` (webhook interception, both directions), `relay-types.ts`.

Modified: `flow-handoff.ts`, `ai/auto-reply.ts`, `ai/handoff-intent.ts` (call `startRelayHandoff`); `whatsapp/meta-api.ts` (`sendMediaMessage` accepts Meta media ID as well as link); `app/api/whatsapp/webhook/route.ts` (agent check before contact creation; customer-relay check right after the message insert, before `dispatchInboundToFlows`; button `Start chat` handling); `components/inbox/message-thread.tsx`, `contact-sidebar.tsx`, the conversation list row, `inbox/page.tsx`; `components/settings/handoff-settings.tsx`; `api/account/handoff-settings/*`; `types/index.ts`.

## 11. Verification

Unit/integration tests: agent message never creates a contact; no flow/AI/automation runs during relay; text + media both directions; `/end` never reaches the customer; FIFO queue promotion; one active per agent; old Start chat button rejected; both 24h window cases; summary failure moves the queue on; Take over notifies the agent and promotes next; account isolation.

Live acceptance with two phones plus one customer phone (or two): handoff → summary → (tap if needed) → two-way text and image → second customer queued and receives "agent will be with you shortly" → `/end` → second customer's summary arrives.

## 12. Decisions made by the designer (check these)

- Customer gets "agent will be with you shortly" when queued **and** when awaiting the agent's Start chat tap; not when the relay goes live immediately.
- No closing message to the customer on `/end`.
- Take over in Prima keeps the conversation human-owned by the person who took over; `/end` returns it to AI.
- Agent typing (instead of tapping Start chat) counts as starting.
- Fixed, Prima-managed template; summary in template is compact, full summary follows after tap.
- No AI rewriting/translation of relayed messages.
- Old `agent_handoff_notifications` table kept but no longer written.

## 13. Left to the builder

Exact copy of system messages, icon choice, RPC signatures, test file layout, how media IDs are reused vs downloaded per Meta limits.
