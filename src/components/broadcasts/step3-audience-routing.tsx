'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import type { CustomField, MessageTemplate, Tag } from '@/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import {
  ArrowLeft,
  ArrowRight,
  Filter,
  GitBranch,
  KeyRound,
  Loader2,
  Reply,
  ShieldAlert,
  ShieldCheck,
  Tags as TagsIcon,
  Upload,
  UserCheck,
  Users,
  X,
} from 'lucide-react';
import { fetchAudienceContacts } from '@/hooks/use-broadcast-composer-send';
import {
  getQuickReplyButtons,
  summarizeAudienceEligibility,
  type BroadcastAudienceConfig,
  type BroadcastAudienceType,
  type BroadcastButtonRoute,
  type BroadcastCustomFieldFilter,
  type BroadcastReplyRoutingConfig,
  type ConsentSuppressionSummary,
  type CustomFieldOperator,
  type ReplyActionKind,
} from '@/lib/broadcasts/composer';

interface FlowOption {
  id: string;
  name: string;
  status: string;
}

interface AgentOption {
  user_id: string;
  full_name: string;
  account_role?: string;
}

interface Step3AudienceRoutingProps {
  template: MessageTemplate;
  audience: BroadcastAudienceConfig;
  onAudienceChange: (audience: BroadcastAudienceConfig) => void;
  replyRouting: BroadcastReplyRoutingConfig;
  onReplyRoutingChange: (routing: BroadcastReplyRoutingConfig) => void;
  onSummaryChange: (summary: ConsentSuppressionSummary | null) => void;
  onNext: () => void;
  onBack: () => void;
}

const AUDIENCE_OPTIONS: Array<{
  type: BroadcastAudienceType;
  label: string;
  description: string;
  icon: typeof Users;
}> = [
  {
    type: 'all',
    label: 'All Contacts',
    description: 'Every eligible contact in this workspace',
    icon: Users,
  },
  {
    type: 'tags',
    label: 'Filter by Tags',
    description: 'Target contacts matching selected tags',
    icon: TagsIcon,
  },
  {
    type: 'custom_field',
    label: 'Custom Field',
    description: 'Filter by a custom field value',
    icon: Filter,
  },
  {
    type: 'csv',
    label: 'Paste / Upload CSV',
    description: 'Provide phone numbers (one per line or CSV)',
    icon: Upload,
  },
];

const OPERATOR_OPTIONS: Array<{ value: CustomFieldOperator; label: string }> = [
  { value: 'is', label: 'is' },
  { value: 'is_not', label: 'is not' },
  { value: 'contains', label: 'contains' },
];

const DEFAULT_ACTIONS: Array<{
  value: ReplyActionKind;
  label: string;
  description: string;
  icon: typeof GitBranch;
}> = [
  {
    value: 'start_flow',
    label: 'Start a flow',
    description: 'Launch a conversational flow when the customer replies',
    icon: GitBranch,
  },
  {
    value: 'assign_agent',
    label: 'Assign to an agent',
    description: 'Hand the reply directly to a designated team member',
    icon: UserCheck,
  },
  {
    value: 'keyword_routing',
    label: 'Use keyword routing',
    description: 'Evaluate workspace keyword automations and standard fallback',
    icon: KeyRound,
  },
];

function parseCsvLines(raw: string): Array<{ phone: string; name?: string }> {
  const rows: Array<{ phone: string; name?: string }> = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(',').map((p) => p.trim());
    const phone = parts[0];
    if (!phone || /^phone$/i.test(phone)) continue;
    rows.push({ phone, name: parts[1] || undefined });
  }
  return rows;
}

export function Step3AudienceRouting({
  template,
  audience,
  onAudienceChange,
  replyRouting,
  onReplyRoutingChange,
  onSummaryChange,
  onNext,
  onBack,
}: Step3AudienceRoutingProps) {
  const [tags, setTags] = useState<Tag[]>([]);
  const [customFields, setCustomFields] = useState<CustomField[]>([]);
  const [flows, setFlows] = useState<FlowOption[]>([]);
  const [agents, setAgents] = useState<AgentOption[]>([]);
  const [loadingMeta, setLoadingMeta] = useState(true);
  const [loadingEstimate, setLoadingEstimate] = useState(false);
  const [summary, setSummary] = useState<ConsentSuppressionSummary | null>(null);
  const [csvText, setCsvText] = useState('');

  const quickReplyButtons = useMemo(
    () => getQuickReplyButtons(template),
    [template],
  );

  // Ensure buttonRoutes matches the selected template's QUICK_REPLY buttons
  useEffect(() => {
    const existingByIndex = new Map(
      replyRouting.buttonRoutes.map((r) => [r.buttonIndex, r]),
    );
    const nextRoutes: BroadcastButtonRoute[] = quickReplyButtons.map((btn) => {
      const existing = existingByIndex.get(btn.index);
      if (existing && existing.buttonText === btn.text) {
        return existing;
      }
      return {
        buttonIndex: btn.index,
        buttonText: btn.text,
        payload: btn.payload,
        action: 'default',
      };
    });

    const changed =
      nextRoutes.length !== replyRouting.buttonRoutes.length ||
      nextRoutes.some(
        (r, i) =>
          r.buttonIndex !== replyRouting.buttonRoutes[i]?.buttonIndex ||
          r.buttonText !== replyRouting.buttonRoutes[i]?.buttonText,
      );

    if (changed) {
      onReplyRoutingChange({
        ...replyRouting,
        buttonRoutes: nextRoutes,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quickReplyButtons]);

  // Load tags, custom fields, flows, and team members
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const supabase = createClient();
        const [tagsRes, fieldsRes, flowsRes, membersRes] = await Promise.all([
          supabase.from('tags').select('*').order('name'),
          supabase.from('custom_fields').select('*').order('field_name'),
          supabase
            .from('flows')
            .select('id, name, status')
            .neq('status', 'archived')
            .order('name'),
          fetch('/api/account/members')
            .then((r) => (r.ok ? r.json() : { members: [] }))
            .catch(() => ({ members: [] })),
        ]);
        if (cancelled) return;
        setTags((tagsRes.data ?? []) as Tag[]);
        setCustomFields((fieldsRes.data ?? []) as CustomField[]);
        setFlows((flowsRes.data ?? []) as FlowOption[]);
        setAgents(
          ((membersRes.members ?? []) as Array<{
            user_id: string;
            full_name: string;
            role?: string;
          }>).map((m) => ({
            user_id: m.user_id,
            full_name: m.full_name,
            account_role: m.role,
          })),
        );
      } finally {
        if (!cancelled) setLoadingMeta(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Recompute audience estimate + consent & suppression breakdown
  const refreshEstimate = useCallback(async () => {
    const isPartiallyConfigured =
      (audience.type === 'tags' && !(audience.tagIds?.length ?? 0)) ||
      (audience.type === 'custom_field' &&
        (!audience.customField?.fieldId || !audience.customField.value)) ||
      (audience.type === 'csv' && !(audience.csvContacts?.length ?? 0));

    if (isPartiallyConfigured) {
      setSummary(null);
      onSummaryChange(null);
      return;
    }

    setLoadingEstimate(true);
    try {
      const supabase = createClient();
      const contacts = await fetchAudienceContacts(supabase, audience);
      const { summary: nextSummary } = summarizeAudienceEligibility(
        contacts,
        template.category,
        Boolean(audience.allowServiceRecovery),
      );
      setSummary(nextSummary);
      onSummaryChange(nextSummary);
    } catch {
      setSummary(null);
      onSummaryChange(null);
    } finally {
      setLoadingEstimate(false);
    }
  }, [audience, template.category, onSummaryChange]);

  useEffect(() => {
    void refreshEstimate();
  }, [refreshEstimate]);

  function toggleTag(tagId: string) {
    const current = audience.tagIds ?? [];
    const next = current.includes(tagId)
      ? current.filter((id) => id !== tagId)
      : [...current, tagId];
    onAudienceChange({ ...audience, tagIds: next });
  }

  function toggleExcludeTag(tagId: string) {
    const current = audience.excludeTagIds ?? [];
    const next = current.includes(tagId)
      ? current.filter((id) => id !== tagId)
      : [...current, tagId];
    onAudienceChange({ ...audience, excludeTagIds: next });
  }

  function updateCustomField(patch: Partial<BroadcastCustomFieldFilter>) {
    const prev = audience.customField ?? {
      fieldId: '',
      operator: 'is' as CustomFieldOperator,
      value: '',
    };
    onAudienceChange({ ...audience, customField: { ...prev, ...patch } });
  }

  function updateButtonRoute(
    buttonIndex: number,
    patch: Partial<BroadcastButtonRoute>,
  ) {
    onReplyRoutingChange({
      ...replyRouting,
      buttonRoutes: replyRouting.buttonRoutes.map((r) =>
        r.buttonIndex === buttonIndex ? { ...r, ...patch } : r,
      ),
    });
  }

  // Routing & audience validation for Next
  const routingIssues = useMemo(() => {
    const issues: string[] = [];
    if (!summary || summary.eligibleCount <= 0) {
      issues.push('At least 1 eligible recipient is required.');
    }
    if (
      replyRouting.defaultAction.type === 'start_flow' &&
      !replyRouting.defaultAction.flowId
    ) {
      issues.push('Pick a flow for the default reply action.');
    }
    if (
      replyRouting.defaultAction.type === 'assign_agent' &&
      !replyRouting.defaultAction.agentId
    ) {
      issues.push('Pick an agent for the default reply action.');
    }
    for (const r of replyRouting.buttonRoutes) {
      if (r.action === 'start_flow' && !r.flowId) {
        issues.push(`Pick a flow for button "${r.buttonText}".`);
      }
      if (r.action === 'assign_agent' && !r.agentId) {
        issues.push(`Pick an agent for button "${r.buttonText}".`);
      }
    }
    return issues;
  }, [summary, replyRouting]);

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-foreground">
          Step 3: Audience &amp; Reply Routing
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Choose your target audience, review consent suppressions, and define
          how customer replies to this broadcast should be routed.
        </p>
      </div>

      {/* Audience Source Picker */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {AUDIENCE_OPTIONS.map((opt) => {
          const Icon = opt.icon;
          const active = audience.type === opt.type;
          return (
            <button
              key={opt.type}
              type="button"
              onClick={() =>
                onAudienceChange({
                  ...audience,
                  type: opt.type,
                  tagIds: opt.type === 'tags' ? audience.tagIds : undefined,
                  customField:
                    opt.type === 'custom_field'
                      ? audience.customField
                      : undefined,
                  csvContacts:
                    opt.type === 'csv' ? audience.csvContacts : undefined,
                })
              }
              className={`flex items-start gap-3 rounded-xl border p-4 text-left transition-all ${
                active
                  ? 'border-primary bg-primary/5 ring-1 ring-primary/30'
                  : 'border-border bg-card/50 hover:border-primary/40'
              }`}
            >
              <div
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${
                  active
                    ? 'bg-primary/15 text-primary'
                    : 'bg-muted text-muted-foreground'
                }`}
              >
                <Icon className="h-4 w-4" />
              </div>
              <div>
                <p className="text-sm font-medium text-foreground">
                  {opt.label}
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {opt.description}
                </p>
              </div>
            </button>
          );
        })}
      </div>

      {/* Tags selector */}
      {audience.type === 'tags' && (
        <div className="rounded-xl border border-border bg-card/50 p-4">
          <p className="mb-3 text-sm font-medium text-foreground">
            Include Contacts with Tags
          </p>
          {loadingMeta ? (
            <Loader2 className="h-4 w-4 animate-spin text-primary" />
          ) : tags.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No tags yet. Create tags in Settings → Fields &amp; tags.
            </p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {tags.map((tag) => {
                const selected = audience.tagIds?.includes(tag.id);
                return (
                  <button
                    key={tag.id}
                    type="button"
                    onClick={() => toggleTag(tag.id)}
                    className={`inline-flex items-center rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                      selected
                        ? 'border-primary/40 bg-primary/15 text-primary'
                        : 'border-border bg-muted text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    <span
                      className="mr-1.5 h-2 w-2 rounded-full"
                      style={{ backgroundColor: tag.color }}
                    />
                    {tag.name}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Custom field selector */}
      {audience.type === 'custom_field' && (
        <div className="space-y-3 rounded-xl border border-border bg-card/50 p-4">
          <p className="text-sm font-medium text-foreground">
            Custom Field Filter
          </p>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_130px_minmax(0,1fr)]">
            <select
              value={audience.customField?.fieldId ?? ''}
              onChange={(e) => updateCustomField({ fieldId: e.target.value })}
              className="h-9 rounded-lg border border-border bg-muted px-2.5 text-sm text-foreground"
            >
              <option value="">Select field…</option>
              {customFields.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.field_name}
                </option>
              ))}
            </select>
            <select
              value={audience.customField?.operator ?? 'is'}
              onChange={(e) =>
                updateCustomField({
                  operator: e.target.value as CustomFieldOperator,
                })
              }
              className="h-9 rounded-lg border border-border bg-muted px-2.5 text-sm text-foreground"
            >
              {OPERATOR_OPTIONS.map((op) => (
                <option key={op.value} value={op.value}>
                  {op.label}
                </option>
              ))}
            </select>
            <Input
              value={audience.customField?.value ?? ''}
              onChange={(e) => updateCustomField({ value: e.target.value })}
              placeholder="Value"
              className="h-9 border-border bg-muted text-foreground"
            />
          </div>
        </div>
      )}

      {/* CSV input */}
      {audience.type === 'csv' && (
        <div className="space-y-2 rounded-xl border border-border bg-card/50 p-4">
          <p className="text-sm font-medium text-foreground">
            Phone Numbers (CSV)
          </p>
          <p className="text-xs text-muted-foreground">
            Enter one contact per line: <code>+96550000001, Sara</code>
          </p>
          <Textarea
            rows={4}
            value={csvText}
            onChange={(e) => {
              const raw = e.target.value;
              setCsvText(raw);
              onAudienceChange({
                ...audience,
                csvContacts: parseCsvLines(raw),
              });
            }}
            placeholder={'+96550000001, Sara\n+96550000002, Ahmed'}
            className="border-border bg-muted font-mono text-xs text-foreground"
          />
        </div>
      )}

      {/* Exclude tags */}
      <div className="rounded-xl border border-border bg-card/50 p-4">
        <div className="mb-2.5 flex items-center gap-2">
          <X className="h-4 w-4 text-red-400" />
          <p className="text-sm font-medium text-foreground">
            Exclude Contacts with Tags
          </p>
          <span className="text-xs text-muted-foreground">(optional)</span>
        </div>
        <div className="flex flex-wrap gap-2">
          {tags.length === 0 ? (
            <span className="text-xs text-muted-foreground">No tags.</span>
          ) : (
            tags.map((tag) => {
              const excluded = audience.excludeTagIds?.includes(tag.id);
              return (
                <button
                  key={tag.id}
                  type="button"
                  onClick={() => toggleExcludeTag(tag.id)}
                  className={`inline-flex items-center rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                    excluded
                      ? 'border-red-500/40 bg-red-500/15 text-red-300'
                      : 'border-border bg-muted text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <span
                    className="mr-1.5 h-2 w-2 rounded-full"
                    style={{ backgroundColor: tag.color }}
                  />
                  {tag.name}
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* Audience Estimate + Consent & Suppression Summary */}
      <div className="space-y-3 rounded-xl border border-border bg-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-primary" />
            <h3 className="text-sm font-semibold text-foreground">
              Audience Estimate &amp; Consent / Suppression Summary
            </h3>
          </div>
          {template.category !== 'Marketing' && (
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <Switch
                checked={Boolean(audience.allowServiceRecovery)}
                onCheckedChange={(checked) =>
                  onAudienceChange({
                    ...audience,
                    allowServiceRecovery: checked,
                  })
                }
              />
              Allow service-recovery contacts (utility only)
            </label>
          )}
        </div>

        {loadingEstimate ? (
          <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin text-primary" />
            Evaluating audience consent &amp; suppression rules…
          </div>
        ) : !summary ? (
          <p className="text-xs text-muted-foreground">
            Finish selecting an audience above to compute eligible recipients.
          </p>
        ) : (
          <div className="space-y-3">
            <div className="grid grid-cols-3 gap-3">
              <div className="rounded-lg border border-border bg-muted/40 p-3">
                <p className="text-[11px] text-muted-foreground">
                  Matched Audience
                </p>
                <p className="mt-1 text-xl font-bold text-foreground">
                  {summary.totalMatched.toLocaleString()}
                </p>
              </div>
              <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3">
                <p className="text-[11px] text-emerald-400">
                  Eligible to Send
                </p>
                <p className="mt-1 text-xl font-bold text-emerald-400">
                  {summary.eligibleCount.toLocaleString()}
                </p>
              </div>
              <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3">
                <p className="text-[11px] text-amber-400">Suppressed</p>
                <p className="mt-1 text-xl font-bold text-amber-400">
                  {summary.suppressedCount.toLocaleString()}
                </p>
              </div>
            </div>

            {summary.suppressedCount > 0 && (
              <div className="flex flex-wrap gap-2 text-[11px] text-muted-foreground">
                {summary.missingConsentCount > 0 && (
                  <span className="rounded-md bg-muted px-2 py-1">
                    No marketing opt-in: {summary.missingConsentCount}
                  </span>
                )}
                {summary.optedOutCount > 0 && (
                  <span className="rounded-md bg-muted px-2 py-1">
                    Opted out: {summary.optedOutCount}
                  </span>
                )}
                {summary.unsubscribedCount > 0 && (
                  <span className="rounded-md bg-muted px-2 py-1">
                    Unsubscribed: {summary.unsubscribedCount}
                  </span>
                )}
                {summary.invalidNumberCount > 0 && (
                  <span className="rounded-md bg-muted px-2 py-1">
                    Invalid number: {summary.invalidNumberCount}
                  </span>
                )}
                {summary.serviceRecoveryCount > 0 && (
                  <span className="rounded-md bg-muted px-2 py-1">
                    Service recovery: {summary.serviceRecoveryCount}
                  </span>
                )}
              </div>
            )}

            {summary.consentFieldMissing && (
              <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <ShieldAlert className="h-3.5 w-3.5 text-amber-400" />
                Server-side consent enforcement will also verify opt-in status
                at send time.
              </p>
            )}
          </div>
        )}
      </div>

      {/* Default Reply Action */}
      <div className="space-y-4 rounded-xl border border-border bg-card p-4">
        <div>
          <h3 className="text-sm font-semibold text-foreground">
            Default Reply Action
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Choose what happens when a recipient sends an unmapped text reply to
            this broadcast (active flows and human-handled threads are never
            interrupted).
          </p>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
          {DEFAULT_ACTIONS.map((opt) => {
            const Icon = opt.icon;
            const active = replyRouting.defaultAction.type === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                onClick={() =>
                  onReplyRoutingChange({
                    ...replyRouting,
                    defaultAction: { type: opt.value },
                  })
                }
                className={`flex flex-col gap-1.5 rounded-xl border p-3.5 text-left transition-all ${
                  active
                    ? 'border-primary bg-primary/5 ring-1 ring-primary/30'
                    : 'border-border bg-muted/30 hover:border-primary/40'
                }`}
              >
                <div className="flex items-center gap-2">
                  <Icon
                    className={`h-4 w-4 ${active ? 'text-primary' : 'text-muted-foreground'}`}
                  />
                  <span className="text-xs font-semibold text-foreground">
                    {opt.label}
                  </span>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  {opt.description}
                </p>
              </button>
            );
          })}
        </div>

        {replyRouting.defaultAction.type === 'start_flow' && (
          <div>
            <label className="mb-1.5 block text-xs font-medium text-muted-foreground">
              Select Flow to Start
            </label>
            <select
              value={replyRouting.defaultAction.flowId ?? ''}
              onChange={(e) => {
                const f = flows.find((x) => x.id === e.target.value);
                onReplyRoutingChange({
                  ...replyRouting,
                  defaultAction: {
                    type: 'start_flow',
                    flowId: f?.id,
                    flowName: f?.name,
                  },
                });
              }}
              className="h-9 w-full rounded-lg border border-border bg-muted px-3 text-sm text-foreground"
            >
              <option value="">Choose a flow…</option>
              {flows.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name} ({f.status})
                </option>
              ))}
            </select>
          </div>
        )}

        {replyRouting.defaultAction.type === 'assign_agent' && (
          <div>
            <label className="mb-1.5 block text-xs font-medium text-muted-foreground">
              Assign Replying Conversation to Agent
            </label>
            <select
              value={replyRouting.defaultAction.agentId ?? ''}
              onChange={(e) => {
                const a = agents.find((x) => x.user_id === e.target.value);
                onReplyRoutingChange({
                  ...replyRouting,
                  defaultAction: {
                    type: 'assign_agent',
                    agentId: a?.user_id,
                    agentName: a?.full_name,
                  },
                });
              }}
              className="h-9 w-full rounded-lg border border-border bg-muted px-3 text-sm text-foreground"
            >
              <option value="">Choose an agent…</option>
              {agents.map((a) => (
                <option key={a.user_id} value={a.user_id}>
                  {a.full_name}
                  {a.account_role ? ` (${a.account_role})` : ''}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      {/* Button-Specific Routing (rendered ONLY when QUICK_REPLY buttons exist) */}
      {replyRouting.buttonRoutes.length > 0 && (
        <div className="space-y-3 rounded-xl border border-border bg-card p-4">
          <div className="flex items-center gap-2">
            <Reply className="h-4 w-4 text-primary" />
            <h3 className="text-sm font-semibold text-foreground">
              Quick-Reply Button Routing
            </h3>
          </div>
          <p className="text-xs text-muted-foreground">
            Route each quick-reply button on this template to a specific flow or
            agent, or inherit the default reply action above.
          </p>

          <div className="space-y-3">
            {replyRouting.buttonRoutes.map((route) => (
              <div
                key={route.buttonIndex}
                className="space-y-2 rounded-lg border border-border bg-muted/30 p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/30 bg-primary/10 px-2.5 py-0.5 text-xs font-medium text-primary">
                    <Reply className="h-3 w-3" />
                    {route.buttonText}
                  </span>

                  <select
                    value={route.action}
                    onChange={(e) =>
                      updateButtonRoute(route.buttonIndex, {
                        action: e.target.value as BroadcastButtonRoute['action'],
                        flowId: undefined,
                        flowName: undefined,
                        agentId: undefined,
                        agentName: undefined,
                      })
                    }
                    className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground"
                  >
                    <option value="default">Use default reply action</option>
                    <option value="start_flow">Start a specific flow</option>
                    <option value="assign_agent">Assign to an agent</option>
                    <option value="keyword_routing">Use keyword routing</option>
                  </select>
                </div>

                {route.action === 'start_flow' && (
                  <select
                    value={route.flowId ?? ''}
                    onChange={(e) => {
                      const f = flows.find((x) => x.id === e.target.value);
                      updateButtonRoute(route.buttonIndex, {
                        flowId: f?.id,
                        flowName: f?.name,
                      });
                    }}
                    className="h-8 w-full rounded-md border border-border bg-background px-2.5 text-xs text-foreground"
                  >
                    <option value="">Select flow for &ldquo;{route.buttonText}&rdquo;…</option>
                    {flows.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.name} ({f.status})
                      </option>
                    ))}
                  </select>
                )}

                {route.action === 'assign_agent' && (
                  <select
                    value={route.agentId ?? ''}
                    onChange={(e) => {
                      const a = agents.find((x) => x.user_id === e.target.value);
                      updateButtonRoute(route.buttonIndex, {
                        agentId: a?.user_id,
                        agentName: a?.full_name,
                      });
                    }}
                    className="h-8 w-full rounded-md border border-border bg-background px-2.5 text-xs text-foreground"
                  >
                    <option value="">Select agent for &ldquo;{route.buttonText}&rdquo;…</option>
                    {agents.map((a) => (
                      <option key={a.user_id} value={a.user_id}>
                        {a.full_name}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {routingIssues.length > 0 && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-300">
          {routingIssues[0]}
        </div>
      )}

      <div className="flex items-center justify-between border-t border-border pt-4">
        <Button
          variant="outline"
          onClick={onBack}
          className="border-border text-muted-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
          Back
        </Button>
        <Button
          onClick={onNext}
          disabled={routingIssues.length > 0 || loadingEstimate}
          className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          Next: Preview &amp; Confirm
          <ArrowRight className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}
