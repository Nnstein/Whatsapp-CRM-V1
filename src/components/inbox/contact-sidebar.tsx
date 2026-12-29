"use client";

import { useState, useEffect, useCallback } from "react";
import { createClient } from "@/lib/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import { cn } from "@/lib/utils";
import type {
  AgentRelaySession,
  Contact,
  Deal,
  ContactNote,
  Tag,
} from "@/types";
import { formatSidebarRelayProblem } from "@/lib/handoff/relay-ui";
import {
  AlertTriangle,
  ArrowDownToLine,
  BellRing,
  Check,
  Copy,
  Database,
  DollarSign,
  ExternalLink,
  Globe,
  Mail,
  Phone,
  Plus,
  Sparkles,
  StickyNote,
  Tag as TagIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { format } from "date-fns";
import { toast } from "sonner";

import { CartPanel } from "./cart-panel";
import { ImportChatModal } from "@/components/chat-import/import-chat-modal";
import { buildOffCrmWhatsAppUrl } from "@/lib/broadcasts/composer";

function safeFormatDate(value: string | null | undefined, pattern: string): string {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return format(d, pattern);
}

interface HandoffContextInfo {
  summary: string;
  problemLine?: string | null;
  createdAt: string;
}

interface CollectedVariableRow {
  key: string;
  value: string;
  source: "flow" | "custom_field";
}

interface ContactSidebarProps {
  contact: Contact | null;
  conversationId?: string;
  activeRelaySession?: AgentRelaySession | null;
  className?: string;
}

export function ContactSidebar({
  contact,
  conversationId,
  activeRelaySession,
  className,
}: ContactSidebarProps) {
  const { accountId } = useAuth();
  const [copied, setCopied] = useState(false);
  const [deals, setDeals] = useState<Deal[]>([]);
  const [notes, setNotes] = useState<ContactNote[]>([]);
  const [importChatOpen, setImportChatOpen] = useState(false);
  const [tags, setTags] = useState<(Tag & { contact_tag_id: string })[]>([]);
  const [collectedVars, setCollectedVars] = useState<CollectedVariableRow[]>(
    [],
  );
  const [handoffInfo, setHandoffInfo] = useState<HandoffContextInfo | null>(
    null,
  );
  const [newNote, setNewNote] = useState("");
  const [addingNote, setAddingNote] = useState(false);

  const fetchContactData = useCallback(async () => {
    if (!contact) return;

    const supabase = createClient();

    const [dealsRes, notesRes, tagsRes, customValsRes, flowRunsRes] =
      await Promise.all([
        supabase
          .from("deals")
          .select("*, stage:pipeline_stages(*)")
          .eq("contact_id", contact.id)
          .order("created_at", { ascending: false }),
        supabase
          .from("contact_notes")
          .select("*")
          .eq("contact_id", contact.id)
          .order("created_at", { ascending: false }),
        supabase
          .from("contact_tags")
          .select("id, tag_id, tags(*)")
          .eq("contact_id", contact.id),
        supabase
          .from("contact_custom_values")
          .select("value, custom_field:custom_fields(field_name)")
          .eq("contact_id", contact.id),
        supabase
          .from("flow_runs")
          .select("vars, status, started_at")
          .eq("contact_id", contact.id)
          .order("started_at", { ascending: false })
          .limit(3),
      ]);

    if (dealsRes.data) setDeals(dealsRes.data);
    if (notesRes.data) setNotes(notesRes.data);
    if (tagsRes.data) {
      const mapped = tagsRes.data
        .filter((ct: Record<string, unknown>) => ct.tags)
        .map((ct: Record<string, unknown>) => ({
          ...(ct.tags as Tag),
          contact_tag_id: ct.id as string,
        }));
      setTags(mapped);
    }

    // Merge collected flow variables + contact custom fields
    const varsList: CollectedVariableRow[] = [];
    const seenKeys = new Set<string>();

    for (const run of flowRunsRes.data ?? []) {
      const rawVars = run.vars as Record<string, unknown> | null;
      if (!rawVars || typeof rawVars !== "object") continue;
      for (const [k, v] of Object.entries(rawVars)) {
        if (seenKeys.has(k) || v === null || v === undefined || v === "") {
          continue;
        }
        seenKeys.add(k);
        varsList.push({
          key: k,
          value: typeof v === "string" ? v : JSON.stringify(v),
          source: "flow",
        });
      }
    }

    for (const cv of (customValsRes.data ?? []) as Array<{
      value?: string | null;
      custom_field?: { field_name?: string } | { field_name?: string }[] | null;
    }>) {
      const fieldObj = Array.isArray(cv.custom_field)
        ? cv.custom_field[0]
        : cv.custom_field;
      const label = fieldObj?.field_name;
      if (!label || !cv.value?.trim() || seenKeys.has(label)) continue;
      seenKeys.add(label);
      varsList.push({
        key: label,
        value: cv.value.trim(),
        source: "custom_field",
      });
    }
    setCollectedVars(varsList);

    // Fetch latest handoff summary once from agent_relay_sessions; fall back
    // to CRM conversation_handoff notification only when no relay session exists.
    if (conversationId) {
      let resolvedHandoff: HandoffContextInfo | null = null;

      const { data: relayRow, error: relayErr } = await supabase
        .from("agent_relay_sessions")
        .select("agent_user_id, status, end_reason, summary_text, summary_error, created_at")
        .eq("conversation_id", conversationId)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (!relayErr && relayRow) {
        let agentName = "Agent";
        if (relayRow.agent_user_id) {
          const { data: prof } = await supabase
            .from("profiles")
            .select("full_name")
            .eq("user_id", relayRow.agent_user_id)
            .maybeSingle();
          if (prof?.full_name) agentName = prof.full_name as string;
        }
        resolvedHandoff = {
          summary:
            (relayRow.summary_text as string | null) ||
            "Conversation handed off to human agent.",
          problemLine: formatSidebarRelayProblem(
            {
              status: relayRow.status as AgentRelaySession["status"],
              end_reason: (relayRow.end_reason as AgentRelaySession["end_reason"]) ?? null,
              summary_error: (relayRow.summary_error as string | null) ?? null,
            },
            agentName,
          ),
          createdAt: relayRow.created_at as string,
        };
      } else {
        const { data: crmNotif } = await supabase
          .from("notifications")
          .select("title, body, created_at")
          .eq("conversation_id", conversationId)
          .eq("type", "conversation_handoff")
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();

        if (crmNotif) {
          resolvedHandoff = {
            summary:
              (crmNotif.body as string | null) ||
              (crmNotif.title as string | null) ||
              "Conversation handed off to human agent.",
            problemLine: null,
            createdAt: crmNotif.created_at as string,
          };
        }
      }

      setHandoffInfo(resolvedHandoff);
    } else {
      setHandoffInfo(null);
    }
  }, [contact, conversationId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchContactData();
  }, [fetchContactData, activeRelaySession?.id, activeRelaySession?.status]);

  const handleCopyPhone = useCallback(async () => {
    if (!contact?.phone) return;
    await navigator.clipboard.writeText(contact.phone);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }, [contact]);

  const handleAddNote = useCallback(async () => {
    if (!contact || !newNote.trim()) return;
    if (!accountId) return;
    setAddingNote(true);

    const supabase = createClient();
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const user = session?.user;

    const { data, error } = await supabase
      .from("contact_notes")
      .insert({
        contact_id: contact.id,
        account_id: accountId,
        user_id: user?.id,
        note_text: newNote.trim(),
      })
      .select()
      .single();

    if (!error && data) {
      setNotes((prev) => [data, ...prev]);
      setNewNote("");
    }
    setAddingNote(false);
  }, [contact, newNote, accountId]);

  if (!contact) {
    return (
      <div
        className={cn(
          "flex h-full w-70 items-center justify-center border-l border-border bg-card",
          className,
        )}
      >
        <p className="text-sm text-muted-foreground">Select a conversation</p>
      </div>
    );
  }

  const displayName = contact.name || contact.phone;
  const initials = displayName.charAt(0).toUpperCase();
  const offCrmWhatsAppUrl = buildOffCrmWhatsAppUrl(contact.phone);

  return (
    <div
      className={cn(
        "flex h-full min-h-0 w-70 flex-col overflow-hidden border-l border-border bg-card",
        className,
      )}
    >
      <ScrollArea className="min-h-0 flex-1 overflow-hidden">
        <div className="p-4 pb-8">
          {/* Customer Identity & Contact Details */}
          <div className="flex flex-col items-center text-center">
            <div className="flex h-16 w-16 items-center justify-center rounded-full bg-muted text-lg font-semibold text-foreground">
              {contact.avatar_url ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={contact.avatar_url}
                  alt={displayName}
                  className="h-16 w-16 rounded-full object-cover"
                />
              ) : (
                initials
              )}
            </div>
            <h3 className="mt-3 text-sm font-semibold text-foreground">
              {displayName}
            </h3>
            {contact.company && (
              <p className="text-xs text-muted-foreground">{contact.company}</p>
            )}
            <div className="mt-1.5 flex flex-wrap items-center justify-center gap-1.5">
              {contact.language && (
                <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium uppercase text-muted-foreground">
                  <Globe className="h-2.5 w-2.5" />
                  {contact.language}
                </span>
              )}
              {contact.ai_enriched_at && (
                <span className="inline-flex items-center gap-1 rounded-full bg-violet-100 px-2 py-0.5 text-[10px] font-medium text-violet-700 dark:bg-violet-900/30 dark:text-violet-300">
                  <Sparkles className="h-2.5 w-2.5" />
                  AI Enriched
                </span>
              )}
            </div>
          </div>

          {/* Contact Actions & Off-CRM Fallback */}
          <div className="mt-4 space-y-2">
            <button
              type="button"
              onClick={handleCopyPhone}
              className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm text-muted-foreground transition-colors hover:bg-muted"
            >
              <Phone className="h-4 w-4 text-muted-foreground" />
              <span className="flex-1 text-left font-mono text-xs">
                {contact.phone}
              </span>
              {copied ? (
                <Check className="h-3 w-3 text-primary" />
              ) : (
                <Copy className="h-3 w-3 text-muted-foreground" />
              )}
            </button>

            {contact.email && (
              <div className="flex items-center gap-2 rounded-lg px-3 py-2 text-xs text-muted-foreground">
                <Mail className="h-4 w-4 shrink-0 text-muted-foreground" />
                <span className="truncate">{contact.email}</span>
              </div>
            )}

            {/* Personal WhatsApp Fallback — explicitly marked off-CRM */}
            {offCrmWhatsAppUrl && (
              <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5">
                <a
                  href={offCrmWhatsAppUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex w-full items-center justify-center gap-1.5 rounded-md bg-amber-500/20 px-2.5 py-1.5 text-xs font-semibold text-amber-300 transition-colors hover:bg-amber-500/30"
                >
                  <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                  <span>Open in personal WhatsApp — off-CRM</span>
                </a>
                <p className="mt-1.5 text-[10px] leading-snug text-amber-200/80">
                  Off-CRM fallback: messages sent in personal WhatsApp will not
                  automatically synchronize with Prima.
                </p>
              </div>
            )}

            {/* Import Chat History */}
            <Button
              variant="outline"
              size="sm"
              className="w-full justify-start gap-2 border-dashed border-border text-xs text-muted-foreground hover:border-primary/40 hover:bg-primary/5 hover:text-primary"
              onClick={() => setImportChatOpen(true)}
            >
              <ArrowDownToLine className="h-3.5 w-3.5" />
              Import Chat History
            </Button>
          </div>

          {/* Handoff Summary (shown once, here in the sidebar) */}
          {handoffInfo && (
            <>
              <div className="my-4 border-t border-border" />
              <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3">
                <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  <BellRing className="h-3.5 w-3.5 text-primary" />
                  Handoff Summary
                </div>
                <p className="whitespace-pre-wrap text-xs leading-relaxed text-foreground">
                  {handoffInfo.summary}
                </p>
                {handoffInfo.problemLine && (
                  <p className="flex items-start gap-1 rounded bg-amber-500/10 p-1.5 text-[11px] text-amber-300">
                    <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                    <span>{handoffInfo.problemLine}</span>
                  </p>
                )}
                <p className="text-[10px] text-muted-foreground">
                  {safeFormatDate(handoffInfo.createdAt, "MMM d, yyyy HH:mm")}
                </p>
              </div>
            </>
          )}

          {/* Divider */}
          <div className="my-4 border-t border-border" />

          {/* Tags */}
          <div>
            <div className="flex items-center gap-2 px-1 text-xs font-medium uppercase tracking-wider text-muted-foreground">
              <TagIcon className="h-3 w-3" />
              Tags
            </div>
            <div className="mt-2 flex flex-wrap gap-1">
              {tags.length === 0 ? (
                <p className="px-1 text-xs text-muted-foreground">No tags</p>
              ) : (
                tags.map((tag) => (
                  <span
                    key={tag.contact_tag_id}
                    className="rounded-full px-2 py-0.5 text-[10px] font-medium"
                    style={{
                      backgroundColor: `${tag.color}20`,
                      color: tag.color,
                    }}
                  >
                    {tag.name}
                  </span>
                ))
              )}
            </div>
          </div>

          {/* Collected Variables (Flow vars + Custom Fields) */}
          <div className="my-4 border-t border-border" />
          <div>
            <div className="flex items-center gap-2 px-1 text-xs font-medium uppercase tracking-wider text-muted-foreground">
              <Database className="h-3 w-3" />
              Collected Variables
            </div>
            <div className="mt-2 space-y-1.5">
              {collectedVars.length === 0 ? (
                <p className="px-1 text-xs text-muted-foreground">
                  No collected variables yet
                </p>
              ) : (
                collectedVars.map((v) => (
                  <div
                    key={`${v.source}:${v.key}`}
                    className="flex items-start justify-between gap-2 rounded-lg bg-muted px-2.5 py-1.5 text-xs"
                  >
                    <span className="font-medium text-muted-foreground">
                      {v.key}
                    </span>
                    <span className="max-w-[60%] wrap-break-word text-right text-foreground">
                      {v.value}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Divider */}
          <div className="my-4 border-t border-border" />

          {/* Product / Order Context (WhatsApp Cart & Native Orders) */}
          <CartPanel contactId={contact.id} conversationId={conversationId} />

          {/* Divider */}
          <div className="my-4 border-t border-border" />

          {/* Active Deals */}
          <div>
            <div className="flex items-center gap-2 px-1 text-xs font-medium uppercase tracking-wider text-muted-foreground">
              <DollarSign className="h-3 w-3" />
              Active Deals
            </div>
            <div className="mt-2 space-y-2">
              {deals.length === 0 ? (
                <p className="px-1 text-xs text-muted-foreground">No deals</p>
              ) : (
                deals.map((deal) => (
                  <div key={deal.id} className="rounded-lg bg-muted px-3 py-2">
                    <p className="text-sm font-medium text-foreground">
                      {deal.title}
                    </p>
                    <div className="mt-1 flex items-center justify-between text-xs text-muted-foreground">
                      <span>
                        {deal.currency ?? "$"}
                        {Number(deal.value ?? 0).toLocaleString()}
                      </span>
                      {deal.stage && (
                        <span
                          className="rounded-full px-1.5 py-0.5 text-[10px]"
                          style={{
                            backgroundColor: `${deal.stage.color}20`,
                            color: deal.stage.color,
                          }}
                        >
                          {deal.stage.name}
                        </span>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Divider */}
          <div className="my-4 border-t border-border" />

          {/* Notes */}
          <div>
            <div className="flex items-center gap-2 px-1 text-xs font-medium uppercase tracking-wider text-muted-foreground">
              <StickyNote className="h-3 w-3" />
              Notes
            </div>
            <div className="mt-2">
              <div className="flex gap-2">
                <textarea
                  value={newNote}
                  onChange={(e) => setNewNote(e.target.value)}
                  placeholder="Add a note..."
                  rows={2}
                  className="flex-1 resize-none rounded-lg border border-border bg-muted px-3 py-2 text-xs text-foreground placeholder-muted-foreground outline-none focus:border-primary/50"
                />
                <Button
                  size="sm"
                  className="h-auto bg-primary px-2 hover:bg-primary/90"
                  onClick={handleAddNote}
                  disabled={!newNote.trim() || addingNote}
                >
                  <Plus className="h-3 w-3" />
                </Button>
              </div>

              <div className="mt-2 space-y-2">
                {notes.map((note) => (
                  <div key={note.id} className="rounded-lg bg-muted px-3 py-2">
                    <p className="whitespace-pre-wrap text-xs text-muted-foreground">
                      {note.note_text}
                    </p>
                    <p className="mt-1 text-[10px] text-muted-foreground">
                      {safeFormatDate(note.created_at, "MMM d, yyyy HH:mm")}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </ScrollArea>

      {/* Import Chat Modal — pinned to this conversation's contact */}
      {contact && (
        <ImportChatModal
          open={importChatOpen}
          onOpenChange={setImportChatOpen}
          contact={{
            id: contact.id,
            name: contact.name,
            phone: contact.phone,
          }}
          onImported={(_convId, count) => {
            setImportChatOpen(false);
            toast.success(
              `${count.toLocaleString()} messages imported successfully!`,
            );
          }}
        />
      )}
    </div>
  );
}
