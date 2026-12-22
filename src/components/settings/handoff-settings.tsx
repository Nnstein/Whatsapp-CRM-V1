'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import {
  AlertCircle,
  BellRing,
  CheckCircle2,
  ExternalLink,
  Globe,
  Link2,
  Loader2,
  Phone,
  Plus,
  RefreshCw,
  Save,
  Send,
  Tag,
  Trash2,
  UserCheck,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { SettingsPanelHead } from './settings-panel-head';
import {
  DEFAULT_HANDOFF_SETTINGS,
  HANDOFF_LANGUAGES,
  isValidNotificationPhone,
  type HandoffDeliveryRecord,
  type HandoffMemberPhone,
  type HandoffSettingsData,
  type HandoffTopicRule,
} from '@/lib/handoff/settings';

interface ApprovedTemplateOption {
  id: string;
  name: string;
  language?: string | null;
  category: string;
  body_text: string;
}

interface RecentConversationOption {
  id: string;
  status: string;
  last_message_text?: string | null;
  contact?: { id: string; name?: string | null; phone: string } | null;
}

const DELIVERY_STATUS_BADGE: Record<string, string> = {
  sent: 'border-primary/30 bg-primary/10 text-primary',
  delivered: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400',
  read: 'border-blue-500/30 bg-blue-500/10 text-blue-400',
  pending: 'border-amber-500/30 bg-amber-500/10 text-amber-400',
  failed: 'border-red-500/30 bg-red-500/10 text-red-400',
};

export function HandoffSettings() {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [migrationPending, setMigrationPending] = useState(false);

  const [settings, setSettings] = useState<HandoffSettingsData>({
    ...DEFAULT_HANDOFF_SETTINGS,
  });
  const [members, setMembers] = useState<HandoffMemberPhone[]>([]);
  const [agentPhones, setAgentPhones] = useState<Record<string, string>>({});
  const [templates, setTemplates] = useState<ApprovedTemplateOption[]>([]);
  const [recentConvs, setRecentConvs] = useState<RecentConversationOption[]>([]);
  const [deliveries, setDeliveries] = useState<HandoffDeliveryRecord[]>([]);

  // New topic rule draft inputs
  const [newTopic, setNewTopic] = useState('');
  const [newKeywords, setNewKeywords] = useState('');
  const [newTopicAgentId, setNewTopicAgentId] = useState('');

  // Conversation-link test state
  const [testConvId, setTestConvId] = useState('');
  const [testingLink, setTestingLink] = useState(false);
  const [sendingTestWa, setSendingTestWa] = useState(false);
  const [testResult, setTestResult] = useState<{
    conversationUrl?: string;
    whatsappMessageId?: string | null;
    error?: string;
  } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/account/handoff-settings', {
        cache: 'no-store',
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || 'Failed to load handoff settings');
        return;
      }
      setSettings(data.settings ?? DEFAULT_HANDOFF_SETTINGS);
      const loadedMembers = (data.members ?? []) as HandoffMemberPhone[];
      setMembers(loadedMembers);
      const phoneMap: Record<string, string> = {};
      for (const m of loadedMembers) {
        phoneMap[m.user_id] = m.notification_phone ?? '';
      }
      setAgentPhones(phoneMap);
      setTemplates((data.approved_templates ?? []) as ApprovedTemplateOption[]);
      const convs = (data.recent_conversations ??
        []) as RecentConversationOption[];
      setRecentConvs(convs);
      if (convs.length > 0 && !testConvId) {
        setTestConvId(convs[0].id);
      }
      setDeliveries((data.deliveries ?? []) as HandoffDeliveryRecord[]);
      setMigrationPending(Boolean(data.migration_pending));
    } catch {
      toast.error('Could not load handoff settings');
    } finally {
      setLoading(false);
    }
  }, [testConvId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleSave() {
    for (const [uid, phone] of Object.entries(agentPhones)) {
      if (phone.trim() && !isValidNotificationPhone(phone)) {
        const name =
          members.find((m) => m.user_id === uid)?.full_name ?? 'Agent';
        toast.error(
          `Invalid WhatsApp phone for ${name}. Use E.164 format (e.g. +96550001234).`,
        );
        return;
      }
    }

    setSaving(true);
    try {
      const res = await fetch('/api/account/handoff-settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings,
          agent_phones: agentPhones,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || 'Failed to save handoff settings');
        return;
      }
      toast.success('Handoff settings saved');
      await load();
    } catch {
      toast.error('Could not reach server');
    } finally {
      setSaving(false);
    }
  }

  function addTopicRule() {
    const topic = newTopic.trim();
    if (!topic || !newTopicAgentId) {
      toast.error('Enter a topic name and choose an agent.');
      return;
    }
    const keywords = newKeywords
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean);
    const rule: HandoffTopicRule = {
      id: `topic-${Date.now()}`,
      topic,
      keywords,
      agent_id: newTopicAgentId,
    };
    setSettings((prev) => ({
      ...prev,
      topic_assignments: [...prev.topic_assignments, rule],
    }));
    setNewTopic('');
    setNewKeywords('');
    setNewTopicAgentId('');
  }

  function removeTopicRule(id: string) {
    setSettings((prev) => ({
      ...prev,
      topic_assignments: prev.topic_assignments.filter((r) => r.id !== id),
    }));
  }

  async function runConversationLinkTest(sendWhatsapp: boolean) {
    const targetAgentId =
      settings.default_agent_id || members[0]?.user_id || undefined;
    const targetPhone = targetAgentId ? agentPhones[targetAgentId] ?? '' : '';

    if (sendWhatsapp) setSendingTestWa(true);
    else setTestingLink(true);
    setTestResult(null);

    try {
      const res = await fetch('/api/account/handoff-settings/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversation_id: testConvId || undefined,
          agent_user_id: targetAgentId,
          agent_phone: targetPhone,
          template_name: settings.notification_template_name,
          template_language: settings.notification_template_language,
          send_whatsapp: sendWhatsapp,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setTestResult({
          conversationUrl: data.conversation_url,
          error: data.error || 'Test failed',
        });
        toast.error(data.error || 'Test failed');
        if (sendWhatsapp) void load();
        return;
      }

      setTestResult({
        conversationUrl: data.conversation_url,
        whatsappMessageId: data.whatsapp_message_id ?? null,
      });
      if (sendWhatsapp) {
        toast.success('Test WhatsApp handoff notification sent');
        void load();
      } else {
        toast.success('Conversation deep-link verified');
      }
    } catch {
      toast.error('Test request failed');
    } finally {
      setTestingLink(false);
      setSendingTestWa(false);
    }
  }

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-primary" />
      </div>
    );
  }

  const defaultAgentPhone = settings.default_agent_id
    ? agentPhones[settings.default_agent_id] ?? ''
    : '';

  return (
    <div className="space-y-6">
      <SettingsPanelHead
        title="Handoff & Agent Notifications"
        description="Configure how human handoffs assign responsible agents, send WhatsApp alerts, and link back into Prima."
      />

      {migrationPending && (
        <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-amber-300">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            <strong>Migration pending:</strong> Apply{' '}
            <code>supabase/migrations/050_handoff_settings.sql</code> against
            Supabase before saving changes.
          </div>
        </div>
      )}

      {/* 1. Enable/disable WhatsApp agent notification + Default designated agent */}
      <Card className="border-border bg-card">
        <CardContent className="space-y-5 p-5">
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-0.5">
              <div className="flex items-center gap-2">
                <BellRing className="h-4 w-4 text-primary" />
                <h3 className="text-sm font-semibold text-foreground">
                  WhatsApp Agent Handoff Notifications
                </h3>
              </div>
              <p className="text-xs text-muted-foreground">
                Send an approved WhatsApp alert with a concise customer summary
                and an authenticated <strong>Open conversation</strong> button
                whenever a thread hands off to a human. In-app CRM notifications
                always stay active as fallback.
              </p>
            </div>
            <Switch
              checked={settings.whatsapp_notifications_enabled}
              onCheckedChange={(checked) =>
                setSettings((prev) => ({
                  ...prev,
                  whatsapp_notifications_enabled: checked,
                }))
              }
            />
          </div>

          <div className="grid grid-cols-1 gap-4 border-t border-border pt-4 sm:grid-cols-2">
            {/* Default designated agent */}
            <div className="space-y-1.5">
              <label className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                <UserCheck className="h-3.5 w-3.5 text-primary" />
                Default Designated Agent
              </label>
              <select
                value={settings.default_agent_id ?? ''}
                onChange={(e) =>
                  setSettings((prev) => ({
                    ...prev,
                    default_agent_id: e.target.value || null,
                  }))
                }
                className="h-9 w-full rounded-lg border border-border bg-muted px-3 text-sm text-foreground"
              >
                <option value="">Fallback to workspace admins</option>
                {members.map((m) => (
                  <option key={m.user_id} value={m.user_id}>
                    {m.full_name} ({m.account_role})
                  </option>
                ))}
              </select>
              <p className="text-[11px] text-muted-foreground">
                Used when no topic or language rule matches the handoff.
              </p>
            </div>

            {/* Notification template selection */}
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">
                Notification Template (Approved)
              </label>
              <select
                value={`${settings.notification_template_name}::${settings.notification_template_language}`}
                onChange={(e) => {
                  const [tplName, tplLang] = e.target.value.split('::');
                  setSettings((prev) => ({
                    ...prev,
                    notification_template_name: tplName || 'bp_agent_handoff_en',
                    notification_template_language: tplLang || 'en',
                  }));
                }}
                className="h-9 w-full rounded-lg border border-border bg-muted px-3 text-sm text-foreground"
              >
                {templates.length === 0 && (
                  <option value="bp_agent_handoff_en::en">
                    bp_agent_handoff_en (en — sync from Meta)
                  </option>
                )}
                {templates.map((t) => (
                  <option
                    key={t.id}
                    value={`${t.name}::${t.language || 'en'}`}
                  >
                    {t.name} ({t.language || 'en'} · {t.category})
                  </option>
                ))}
                {templates.length > 0 &&
                  !templates.some(
                    (t) => t.name === settings.notification_template_name,
                  ) && (
                    <option
                      value={`${settings.notification_template_name}::${settings.notification_template_language}`}
                    >
                      {settings.notification_template_name} (
                      {settings.notification_template_language} — not synced)
                    </option>
                  )}
              </select>
              <p className="text-[11px] text-muted-foreground">
                Recommended: approved <code>bp_agent_handoff_en</code> with a
                dynamic URL button pointing to <code>/inbox?c={'{{1}}'}</code>.
              </p>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* 2. Agent WhatsApp Numbers */}
      <Card className="border-border bg-card">
        <CardContent className="space-y-4 p-5">
          <div className="flex items-center gap-2">
            <Phone className="h-4 w-4 text-primary" />
            <h3 className="text-sm font-semibold text-foreground">
              Agent WhatsApp Numbers
            </h3>
          </div>
          <p className="text-xs text-muted-foreground">
            Enter each agent&rsquo;s WhatsApp number in E.164 format (e.g.{' '}
            <code>+96550001234</code>) so handoff alerts reach the right person
            on mobile.
          </p>

          <div className="space-y-2.5">
            {members.map((m) => (
              <div
                key={m.user_id}
                className="grid grid-cols-1 items-center gap-2 rounded-lg border border-border bg-muted/30 p-3 sm:grid-cols-[minmax(0,1fr)_240px]"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-foreground">
                    {m.full_name}
                    {settings.default_agent_id === m.user_id && (
                      <span className="ml-2 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                        Default
                      </span>
                    )}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    {m.email ?? m.account_role}
                  </p>
                </div>
                <Input
                  value={agentPhones[m.user_id] ?? ''}
                  onChange={(e) =>
                    setAgentPhones((prev) => ({
                      ...prev,
                      [m.user_id]: e.target.value,
                    }))
                  }
                  placeholder="+96550001234"
                  className="h-8 border-border bg-background font-mono text-xs text-foreground"
                />
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      {/* 3. Language-Based & Topic-Based Assignment */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Language-based assignment */}
        <Card className="border-border bg-card">
          <CardContent className="space-y-4 p-5">
            <div className="flex items-center gap-2">
              <Globe className="h-4 w-4 text-primary" />
              <h3 className="text-sm font-semibold text-foreground">
                Language-Based Assignment
              </h3>
            </div>
            <p className="text-xs text-muted-foreground">
              Route handoffs to a specific agent based on the customer&rsquo;s
              detected language.
            </p>

            <div className="space-y-3">
              {HANDOFF_LANGUAGES.map((lang) => (
                <div
                  key={lang.code}
                  className="flex items-center justify-between gap-3"
                >
                  <span className="text-xs font-medium text-foreground">
                    {lang.label}
                  </span>
                  <select
                    value={settings.language_assignments[lang.code] ?? ''}
                    onChange={(e) => {
                      const val = e.target.value;
                      setSettings((prev) => {
                        const next = { ...prev.language_assignments };
                        if (val) next[lang.code] = val;
                        else delete next[lang.code];
                        return { ...prev, language_assignments: next };
                      });
                    }}
                    className="h-8 w-52 rounded-md border border-border bg-muted px-2.5 text-xs text-foreground"
                  >
                    <option value="">Use default agent</option>
                    {members.map((m) => (
                      <option key={m.user_id} value={m.user_id}>
                        {m.full_name}
                      </option>
                    ))}
                  </select>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>

        {/* Topic-based assignment */}
        <Card className="border-border bg-card">
          <CardContent className="space-y-4 p-5">
            <div className="flex items-center gap-2">
              <Tag className="h-4 w-4 text-primary" />
              <h3 className="text-sm font-semibold text-foreground">
                Topic-Based Assignment
              </h3>
            </div>
            <p className="text-xs text-muted-foreground">
              Override language/default routing when a handoff matches a topic
              or keyword (e.g. Returns, Shade Match, Orders).
            </p>

            {settings.topic_assignments.length > 0 && (
              <div className="space-y-2">
                {settings.topic_assignments.map((rule) => {
                  const agentName =
                    members.find((m) => m.user_id === rule.agent_id)
                      ?.full_name ?? rule.agent_id;
                  return (
                    <div
                      key={rule.id}
                      className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="font-medium text-foreground">
                          {rule.topic} →{' '}
                          <span className="text-primary">{agentName}</span>
                        </p>
                        {rule.keywords.length > 0 && (
                          <p className="truncate text-[11px] text-muted-foreground">
                            Keywords: {rule.keywords.join(', ')}
                          </p>
                        )}
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        onClick={() => removeTopicRule(rule.id)}
                        className="h-7 w-7 text-muted-foreground hover:text-red-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="space-y-2 rounded-lg border border-dashed border-border p-3">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <Input
                  value={newTopic}
                  onChange={(e) => setNewTopic(e.target.value)}
                  placeholder="Topic (e.g. Returns)"
                  className="h-8 border-border bg-muted text-xs text-foreground"
                />
                <select
                  value={newTopicAgentId}
                  onChange={(e) => setNewTopicAgentId(e.target.value)}
                  className="h-8 rounded-md border border-border bg-muted px-2 text-xs text-foreground"
                >
                  <option value="">Select agent…</option>
                  {members.map((m) => (
                    <option key={m.user_id} value={m.user_id}>
                      {m.full_name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex gap-2">
                <Input
                  value={newKeywords}
                  onChange={(e) => setNewKeywords(e.target.value)}
                  placeholder="Keywords (comma-separated, e.g. refund, return, استرجاع)"
                  className="h-8 flex-1 border-border bg-muted text-xs text-foreground"
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={addTopicRule}
                  className="h-8 border-border text-xs"
                >
                  <Plus className="mr-1 h-3.5 w-3.5" />
                  Add
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Save Settings Bar */}
      <div className="flex justify-end">
        <Button
          onClick={handleSave}
          disabled={saving}
          className="bg-primary text-primary-foreground hover:bg-primary/90"
        >
          {saving ? (
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          ) : (
            <Save className="mr-2 h-4 w-4" />
          )}
          Save Handoff Settings
        </Button>
      </div>

      {/* 4. Conversation-Link Test */}
      <Card className="border-border bg-card">
        <CardContent className="space-y-4 p-5">
          <div className="flex items-center gap-2">
            <Link2 className="h-4 w-4 text-primary" />
            <h3 className="text-sm font-semibold text-foreground">
              Conversation-Link Test
            </h3>
          </div>
          <p className="text-xs text-muted-foreground">
            Verify that the authenticated <strong>Open conversation</strong>{' '}
            link opens the exact Prima thread on desktop or mobile, and
            optionally send a live test WhatsApp alert to the default agent (
            {defaultAgentPhone || 'no number set'}).
          </p>

          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            <select
              value={testConvId}
              onChange={(e) => setTestConvId(e.target.value)}
              className="h-9 flex-1 rounded-lg border border-border bg-muted px-3 text-xs text-foreground"
            >
              {recentConvs.length === 0 ? (
                <option value="">No conversations available yet</option>
              ) : (
                recentConvs.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.contact?.name || c.contact?.phone || c.id.slice(0, 8)} —{' '}
                    {(c.last_message_text || c.status).slice(0, 45)}
                  </option>
                ))
              )}
            </select>

            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={testingLink || recentConvs.length === 0}
                onClick={() => void runConversationLinkTest(false)}
                className="border-border text-xs"
              >
                {testingLink ? (
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Link2 className="mr-1.5 h-3.5 w-3.5" />
                )}
                Verify Link
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={
                  sendingTestWa ||
                  recentConvs.length === 0 ||
                  !defaultAgentPhone.trim()
                }
                onClick={() => void runConversationLinkTest(true)}
                className="bg-primary text-xs text-primary-foreground hover:bg-primary/90"
              >
                {sendingTestWa ? (
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Send className="mr-1.5 h-3.5 w-3.5" />
                )}
                Send WhatsApp Test
              </Button>
            </div>
          </div>

          {testResult && (
            <div
              className={`space-y-1.5 rounded-lg border p-3 text-xs ${
                testResult.error
                  ? 'border-red-500/30 bg-red-500/10 text-red-300'
                  : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
              }`}
            >
              {testResult.error ? (
                <p className="flex items-center gap-1.5 font-medium">
                  <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                  {testResult.error}
                </p>
              ) : (
                <p className="flex items-center gap-1.5 font-medium">
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                  {testResult.whatsappMessageId
                    ? `WhatsApp alert sent (Message ID: ${testResult.whatsappMessageId})`
                    : 'Authenticated conversation deep-link generated successfully.'}
                </p>
              )}
              {testResult.conversationUrl && (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <code className="break-all rounded bg-black/20 px-2 py-0.5 text-[11px]">
                    {testResult.conversationUrl}
                  </code>
                  <Link
                    href={`/inbox?c=${testConvId}`}
                    className="inline-flex items-center gap-1 font-medium underline"
                  >
                    Open conversation
                    <ExternalLink className="h-3 w-3" />
                  </Link>
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* 5. WhatsApp Delivery Status Log */}
      <Card className="border-border bg-card">
        <CardContent className="space-y-4 p-5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-foreground">
                WhatsApp Handoff Delivery Status
              </h3>
              <p className="text-xs text-muted-foreground">
                Recent handoff notifications dispatched to agents. Failed
                WhatsApp deliveries remain visible here and inside Prima
                Notifications.
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void load()}
              className="border-border text-xs"
            >
              <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
              Refresh
            </Button>
          </div>

          {deliveries.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
              No handoff notifications recorded yet.
            </p>
          ) : (
            <div className="divide-y divide-border rounded-lg border border-border">
              {deliveries.map((d) => (
                <div
                  key={d.id}
                  className="flex flex-col gap-2 p-3 text-xs sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase ${
                          DELIVERY_STATUS_BADGE[d.status] ??
                          DELIVERY_STATUS_BADGE.pending
                        }`}
                      >
                        {d.status}
                      </span>
                      <span className="font-medium text-foreground">
                        {d.agent_name || 'Assigned Agent'}
                      </span>
                      {d.agent_phone && (
                        <span className="font-mono text-muted-foreground">
                          ({d.agent_phone})
                        </span>
                      )}
                      {d.source === 'crm_fallback' && (
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                          CRM Notification
                        </span>
                      )}
                    </div>
                    {d.summary_preview && (
                      <p className="line-clamp-2 text-muted-foreground">
                        {d.summary_preview}
                      </p>
                    )}
                    {d.error_message && (
                      <p className="text-red-400">Error: {d.error_message}</p>
                    )}
                    <div className="flex flex-wrap items-center gap-2 text-[10px] text-muted-foreground">
                      <span>{new Date(d.created_at).toLocaleString()}</span>
                      {d.template_name && <span>• Template: {d.template_name}</span>}
                      {d.whatsapp_message_id && (
                        <span className="font-mono">
                          • ID: {d.whatsapp_message_id}
                        </span>
                      )}
                    </div>
                  </div>

                  {d.conversation_id && (
                    <Link
                      href={`/inbox?c=${d.conversation_id}`}
                      className="inline-flex shrink-0 items-center gap-1 self-start rounded-md border border-border px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-muted sm:self-center"
                    >
                      Open conversation
                      <ExternalLink className="h-3 w-3" />
                    </Link>
                  )}
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
