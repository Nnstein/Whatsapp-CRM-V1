'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import type {
  Broadcast,
  BroadcastRecipient,
  Conversation,
  MessageTemplate,
  RecipientStatus,
} from '@/types';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  AlertCircle,
  ArrowLeft,
  CheckCheck,
  ChevronDown,
  Download,
  ExternalLink,
  Eye,
  FileText,
  Filter,
  GitBranch,
  Image as ImageIcon,
  Loader2,
  MessageCircle,
  RefreshCw,
  Reply,
  Send,
  Trash2,
  UserCheck,
  Users,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  getBroadcastStatus,
  getRecipientStatus,
} from '@/lib/broadcast-status';
import {
  formatLanguageLabel,
  parsePersistedBroadcastMeta,
} from '@/lib/broadcasts/composer';

interface StatCardProps {
  label: string;
  value: number;
  total: number;
  icon: React.ReactNode;
  color: string;
}

function StatCard({ label, value, total, icon, color }: StatCardProps) {
  const pct = total > 0 ? Math.round((value / total) * 100) : 0;
  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <div className="flex items-center justify-between">
        <div
          className={`flex h-8 w-8 items-center justify-center rounded-lg ${color}`}
        >
          {icon}
        </div>
        <span className="text-xs text-muted-foreground">{pct}%</span>
      </div>
      <p className="mt-3 text-2xl font-bold text-foreground">
        {value.toLocaleString()}
      </p>
      <p className="text-xs text-muted-foreground">{label}</p>
    </div>
  );
}

interface FunnelStep {
  label: string;
  value: number;
  color: string;
}

function FunnelChart({ steps }: { steps: FunnelStep[] }) {
  const max = Math.max(...steps.map((s) => s.value), 1);
  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <h3 className="mb-4 text-sm font-medium text-foreground">
        Delivery Funnel
      </h3>
      <div className="space-y-2">
        {steps.map((step) => {
          const pctOfMax = Math.max(5, Math.round((step.value / max) * 100));
          const pctOfSent =
            steps[0].value > 0
              ? Math.round((step.value / steps[0].value) * 100)
              : 0;
          return (
            <div key={step.label} className="flex items-center gap-3">
              <span className="w-20 shrink-0 text-xs text-muted-foreground">
                {step.label}
              </span>
              <div className="relative h-7 flex-1 rounded-full bg-muted">
                <div
                  className={`h-7 rounded-full ${step.color} transition-[width] duration-500`}
                  style={{ width: `${pctOfMax}%` }}
                />
                <span className="absolute inset-0 flex items-center px-3 text-xs font-medium text-foreground">
                  {step.value.toLocaleString()}
                  <span className="ml-2 text-muted-foreground/80">
                    ({pctOfSent}%)
                  </span>
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

interface ResultingFlowRun {
  id: string;
  flow_id: string;
  status: string;
  current_node_key: string | null;
  started_at: string;
  ended_at: string | null;
  end_reason: string | null;
  vars?: Record<string, unknown> | null;
  flow?: { id: string; name: string } | null;
  contact?: { id: string; name?: string | null; phone: string } | null;
}

interface ResultingConversation extends Conversation {
  handling_mode?: 'ai' | 'human';
}

type ExtendedRecipient = BroadcastRecipient & {
  failure_code?: string | null;
  error_code?: string | null;
  reply_route?: string | null;
  routing_decision?: string | null;
  reply_text?: string | null;
};

const RECIPIENT_STATUSES: readonly RecipientStatus[] = [
  'pending',
  'sent',
  'delivered',
  'read',
  'replied',
  'failed',
];

function toCsv(rows: string[][]): string {
  const escape = (v: string) => `"${v.replace(/"/g, '""')}"`;
  return rows.map((r) => r.map(escape).join(',')).join('\n');
}

function downloadBlob(filename: string, content: string) {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export default function BroadcastDetailPage() {
  const params = useParams();
  const router = useRouter();
  const broadcastId = params.id as string;

  const [broadcast, setBroadcast] = useState<Broadcast | null>(null);
  const [templateRow, setTemplateRow] = useState<MessageTemplate | null>(null);
  const [recipients, setRecipients] = useState<ExtendedRecipient[]>([]);
  const [flowRuns, setFlowRuns] = useState<ResultingFlowRun[]>([]);
  const [conversations, setConversations] = useState<ResultingConversation[]>([]);
  const [agentNames, setAgentNames] = useState<Map<string, string>>(new Map());
  const [flowNames, setFlowNames] = useState<Map<string, string>>(new Map());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<RecipientStatus | 'all'>(
    'all',
  );
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [autoRetryDays, setAutoRetryDays] = useState(3);
  const [updatingAutoRetry, setUpdatingAutoRetry] = useState(false);
  const [senderProfile, setSenderProfile] = useState<{
    full_name: string | null;
    email: string | null;
    account_role: string | null;
  } | null>(null);
  const [senderNumber, setSenderNumber] = useState<{
    label: string;
    phone_number_id: string;
  } | null>(null);

  useEffect(() => {
    let timerId: ReturnType<typeof setTimeout> | null = null;
    const supabase = createClient();

    async function fetchData() {
      try {
        const { data: bc, error: bcError } = await supabase
          .from('broadcasts')
          .select('*')
          .eq('id', broadcastId)
          .single();

        if (bcError) throw bcError;
        setBroadcast(bc);

        const [profRes, cfgRes, tplRes, recsRes, flowsMetaRes, profilesMetaRes] =
          await Promise.all([
            bc.user_id
              ? supabase
                  .from('profiles')
                  .select('full_name, email, account_role')
                  .eq('user_id', bc.user_id)
                  .maybeSingle()
              : Promise.resolve({ data: null }),
            bc.whatsapp_config_id
              ? supabase
                  .from('whatsapp_config')
                  .select('label, phone_number_id')
                  .eq('id', bc.whatsapp_config_id)
                  .maybeSingle()
              : Promise.resolve({ data: null }),
            supabase
              .from('message_templates')
              .select('*')
              .eq('name', bc.template_name)
              .eq('language', bc.template_language || 'en_US')
              .maybeSingle(),
            supabase
              .from('broadcast_recipients')
              .select('*, contact:contacts!broadcast_recipients_contact_id_fkey(*)')
              .eq('broadcast_id', broadcastId)
              .order('created_at', { ascending: false }),
            supabase.from('flows').select('id, name'),
            supabase.from('profiles').select('user_id, full_name, email'),
          ]);

        setSenderProfile(profRes.data ?? null);
        setSenderNumber(cfgRes.data ?? null);
        setTemplateRow((tplRes.data as MessageTemplate | null) ?? null);

        if (recsRes.error) throw recsRes.error;
        const loadedRecipients = (recsRes.data ?? []) as ExtendedRecipient[];
        setRecipients(loadedRecipients);

        const fMap = new Map<string, string>();
        for (const f of flowsMetaRes.data ?? []) {
          fMap.set(f.id as string, f.name as string);
        }
        setFlowNames(fMap);

        const aMap = new Map<string, string>();
        for (const p of profilesMetaRes.data ?? []) {
          aMap.set(
            p.user_id as string,
            (p.full_name as string) || (p.email as string) || 'Agent',
          );
        }
        setAgentNames(aMap);

        // Fetch resulting flow executions & resulting conversations for targeted contacts
        const contactIds = [
          ...new Set(
            loadedRecipients
              .map((r) => r.contact_id)
              .filter((id): id is string => Boolean(id)),
          ),
        ].slice(0, 200);

        if (contactIds.length > 0) {
          const [runsRes, convsRes] = await Promise.all([
            supabase
              .from('flow_runs')
              .select(
                'id, flow_id, status, current_node_key, started_at, ended_at, end_reason, vars, flow:flows(id, name), contact:contacts(id, name, phone)',
              )
              .in('contact_id', contactIds)
              .gte('started_at', bc.created_at)
              .order('started_at', { ascending: false })
              .limit(50),
            supabase
              .from('conversations')
              .select('*, contact:contacts(*)')
              .in('contact_id', contactIds)
              .gte('updated_at', bc.created_at)
              .order('last_message_at', { ascending: false })
              .limit(50),
          ]);

          if (runsRes.data) {
            setFlowRuns(runsRes.data as unknown as ResultingFlowRun[]);
          }
          if (convsRes.data) {
            setConversations(convsRes.data as ResultingConversation[]);
          }
        }

        if (bc.status === 'sending') {
          timerId = setTimeout(fetchData, 2500);
        }
      } catch (err) {
        setError(
          err instanceof Error ? err.message : 'Failed to load broadcast',
        );
      } finally {
        setLoading(false);
      }
    }

    void fetchData();

    const channel = supabase
      .channel(`broadcast-detail-${broadcastId}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'broadcast_recipients',
          filter: `broadcast_id=eq.${broadcastId}`,
        },
        () => {
          void fetchData();
        },
      )
      .subscribe();

    return () => {
      if (timerId) clearTimeout(timerId);
      supabase.removeChannel(channel);
    };
  }, [broadcastId]);

  const filteredRecipients = useMemo(
    () =>
      statusFilter === 'all'
        ? recipients
        : recipients.filter((r) => r.status === statusFilter),
    [recipients, statusFilter],
  );

  const persistedMeta = useMemo(
    () =>
      parsePersistedBroadcastMeta(
        broadcast?.template_variables,
        broadcast?.audience_filter,
      ),
    [broadcast?.template_variables, broadcast?.audience_filter],
  );

  function handleExport() {
    if (!broadcast) return;
    const header = [
      'Contact',
      'Phone',
      'Status',
      'Outbound Message ID',
      'Sent At',
      'Delivered At',
      'Read At',
      'Replied At',
      'Routing Decision',
      'Error Code',
      'Error',
    ];
    const rows = recipients.map((r) => [
      r.contact?.name ?? '',
      r.contact?.phone ?? '',
      r.status,
      r.whatsapp_message_id ?? '',
      r.sent_at ?? '',
      r.delivered_at ?? '',
      r.read_at ?? '',
      r.replied_at ?? '',
      r.routing_decision ?? r.reply_route ?? '',
      r.failure_code ?? r.error_code ?? '',
      r.error_message ?? '',
    ]);
    const csv = toCsv([header, ...rows]);
    const safeName = broadcast.name
      .replace(/[^a-z0-9-_]+/gi, '-')
      .toLowerCase();
    downloadBlob(`broadcast-${safeName}-${broadcastId.slice(0, 8)}.csv`, csv);
  }

  async function handleDelete() {
    setDeleting(true);
    const supabase = createClient();
    const { error: delErr } = await supabase
      .from('broadcasts')
      .delete()
      .eq('id', broadcastId);
    setDeleting(false);
    if (delErr) {
      toast.error(`Failed to delete: ${delErr.message}`);
      return;
    }
    toast.success('Broadcast deleted');
    router.push('/broadcasts');
  }

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-primary" />
      </div>
    );
  }

  if (error || !broadcast) {
    return (
      <div className="flex h-64 flex-col items-center justify-center gap-2">
        <p className="text-sm text-red-400">{error ?? 'Broadcast not found'}</p>
        <Button variant="outline" onClick={() => router.push('/broadcasts')}>
          Back to Broadcasts
        </Button>
      </div>
    );
  }

  const status = getBroadcastStatus(broadcast.status);
  const funnelSteps: FunnelStep[] = [
    { label: 'Sent', value: broadcast.sent_count, color: 'bg-primary' },
    { label: 'Delivered', value: broadcast.delivered_count, color: 'bg-teal-500' },
    { label: 'Read', value: broadcast.read_count, color: 'bg-blue-500' },
    { label: 'Replied', value: broadcast.replied_count, color: 'bg-indigo-500' },
  ];

  const cap131049Count = recipients.filter(
    (r) =>
      r.status === 'failed' &&
      (r.failure_code ?? r.error_code) === '131049',
  ).length;
  const scheduledRetryCount = recipients.filter((r) =>
    Boolean(r.next_retry_at),
  ).length;

  async function handleToggleAutoRetry(enabled: boolean) {
    setUpdatingAutoRetry(true);
    try {
      const res = await fetch(`/api/broadcasts/${broadcastId}/auto-retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          enabled ? { enabled: true, days: autoRetryDays } : { enabled: false },
        ),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to update auto-retry');
      }
      setBroadcast((prev) =>
        prev
          ? {
              ...prev,
              auto_retry_131049: Boolean(data.auto_retry_131049),
              auto_retry_until: data.auto_retry_until ?? null,
            }
          : prev,
      );
      if (enabled) {
        toast.success(
          data.scheduledCount > 0
            ? `Auto-retry enabled — ${data.scheduledCount} recipient(s) scheduled.`
            : 'Auto-retry enabled for future 131049 failures.',
        );
      } else {
        toast.success('Auto-retry disabled.');
      }
      // Refresh recipient schedule timestamps immediately.
      const supabase = createClient();
      const { data: refreshed } = await supabase
        .from('broadcast_recipients')
        .select('*, contact:contacts!broadcast_recipients_contact_id_fkey(*)')
        .eq('broadcast_id', broadcastId)
        .order('created_at', { ascending: false });
      if (refreshed) setRecipients(refreshed as ExtendedRecipient[]);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Failed to update auto-retry',
      );
    } finally {
      setUpdatingAutoRetry(false);
    }
  }

  const routing = persistedMeta.replyRouting;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-center gap-4">
          <Button
            variant="outline"
            size="icon"
            onClick={() => router.push('/broadcasts')}
            className="border-border"
          >
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <div>
            <div className="flex items-center gap-3">
              <h1 className="text-2xl font-bold text-foreground">
                {broadcast.name}
              </h1>
              <span
                className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${status.classes}`}
              >
                {status.label}
              </span>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
              <span>
                Template:{' '}
                <strong className="text-foreground">
                  {broadcast.template_name}
                </strong>{' '}
                ({formatLanguageLabel(broadcast.template_language)})
              </span>
              <span>•</span>
              <span>
                Sent By:{' '}
                <strong className="text-foreground">
                  {senderProfile?.full_name || senderProfile?.email || 'System'}
                </strong>
              </span>
              <span>•</span>
              <span>
                WhatsApp Number:{' '}
                <strong className="text-foreground">
                  {senderNumber
                    ? `${senderNumber.label} (${senderNumber.phone_number_id})`
                    : 'Default Number'}
                </strong>
              </span>
              <span>•</span>
              <span>
                Created {new Date(broadcast.created_at).toLocaleString()}
              </span>
            </div>
          </div>
        </div>

        {confirmDelete ? (
          <div className="flex items-center gap-2 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-1.5 text-sm">
            <span className="text-red-300">Delete this broadcast?</span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setConfirmDelete(false)}
              disabled={deleting}
              className="h-7 border-border bg-transparent text-muted-foreground"
            >
              Cancel
            </Button>
            <Button
              size="sm"
              onClick={handleDelete}
              disabled={deleting}
              className="h-7 bg-red-600 text-white hover:bg-red-700"
            >
              {deleting ? 'Deleting…' : 'Confirm'}
            </Button>
          </div>
        ) : (
          <Button
            variant="outline"
            size="sm"
            disabled={broadcast.status === 'sending'}
            onClick={() => setConfirmDelete(true)}
            className="border-red-500/30 bg-transparent text-red-400 hover:bg-red-500/10 disabled:opacity-40"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Delete
          </Button>
        )}
      </div>

      {/* 1. Delivery, read, failure, and reply counts */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <StatCard
          label="Total Recipients"
          value={broadcast.total_recipients}
          total={broadcast.total_recipients}
          icon={<Users className="h-4 w-4" />}
          color="bg-muted text-muted-foreground"
        />
        <StatCard
          label="Sent"
          value={broadcast.sent_count}
          total={broadcast.total_recipients}
          icon={<Send className="h-4 w-4" />}
          color="bg-primary/10 text-primary"
        />
        <StatCard
          label="Delivered"
          value={broadcast.delivered_count}
          total={broadcast.total_recipients}
          icon={<CheckCheck className="h-4 w-4" />}
          color="bg-teal-500/10 text-teal-400"
        />
        <StatCard
          label="Read"
          value={broadcast.read_count}
          total={broadcast.total_recipients}
          icon={<Eye className="h-4 w-4" />}
          color="bg-blue-500/10 text-blue-400"
        />
        <StatCard
          label="Replied"
          value={broadcast.replied_count}
          total={broadcast.total_recipients}
          icon={<MessageCircle className="h-4 w-4" />}
          color="bg-indigo-500/10 text-indigo-400"
        />
        <StatCard
          label="Failed"
          value={broadcast.failed_count}
          total={broadcast.total_recipients}
          icon={<AlertCircle className="h-4 w-4" />}
          color="bg-red-500/10 text-red-400"
        />
      </div>

      <FunnelChart steps={funnelSteps} />

      {(Boolean(broadcast.auto_retry_131049) || cap131049Count > 0) && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/30 bg-amber-500/5 p-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-sm font-medium text-foreground">
              <RefreshCw className="h-4 w-4 text-amber-400" />
              Meta Error 131049 Auto-Retry
              {broadcast.auto_retry_131049 ? (
                <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-400">
                  Active
                </span>
              ) : (
                <span className="rounded-full border border-border bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                  Off
                </span>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              {broadcast.auto_retry_131049 ? (
                <>
                  {scheduledRetryCount > 0
                    ? `${scheduledRetryCount} recipient(s) queued with spaced backoff (24h → 36h → 48h). `
                    : 'Any recipient throttled by Meta error 131049 will be queued automatically. '}
                  {broadcast.auto_retry_until && (
                    <>
                      Window ends{' '}
                      <strong className="text-foreground">
                        {new Date(broadcast.auto_retry_until).toLocaleString()}
                      </strong>
                      .
                    </>
                  )}
                </>
              ) : (
                <>
                  {cap131049Count} recipient(s) were blocked by Meta&apos;s per-user
                  marketing cap (131049). Enable auto-retry to resend with safe
                  24h → 36h → 48h spacing (excludes opted-out and US +1 numbers).
                </>
              )}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {broadcast.auto_retry_131049 ? (
              <Button
                variant="outline"
                size="sm"
                disabled={updatingAutoRetry}
                onClick={() => void handleToggleAutoRetry(false)}
                className="border-border"
              >
                {updatingAutoRetry && (
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                )}
                Disable Auto-Retry
              </Button>
            ) : (
              <>
                <div className="flex items-center gap-1 rounded-md border border-border bg-background p-0.5">
                  {[1, 3, 5, 7].map((days) => (
                    <button
                      key={days}
                      type="button"
                      onClick={() => setAutoRetryDays(days)}
                      className={`rounded px-2 py-1 text-[11px] font-medium transition-colors ${
                        autoRetryDays === days
                          ? 'bg-primary text-primary-foreground'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      {days}d
                    </button>
                  ))}
                </div>
                <Button
                  size="sm"
                  disabled={updatingAutoRetry}
                  onClick={() => void handleToggleAutoRetry(true)}
                >
                  {updatingAutoRetry && (
                    <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                  )}
                  Enable Auto-Retry
                </Button>
              </>
            )}
          </div>
        </div>
      )}

      {/* 2. Selected template & submitted parameters + Reply-routing configuration */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Selected Template & Submitted Parameters */}
        <div className="space-y-3 rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <FileText className="h-4 w-4 text-primary" />
              <h2 className="text-sm font-semibold text-foreground">
                Selected Template &amp; Submitted Parameters
              </h2>
            </div>
            {templateRow?.category && (
              <span className="rounded-full border border-purple-500/30 bg-purple-500/10 px-2 py-0.5 text-[10px] font-medium text-purple-400">
                {templateRow.category}
              </span>
            )}
          </div>

          <div className="rounded-lg bg-muted/40 p-3 text-xs space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-foreground">
                {broadcast.template_name}
              </span>
              <span className="text-muted-foreground">
                {formatLanguageLabel(broadcast.template_language)}
              </span>
            </div>
            {templateRow?.body_text && (
              <p className="whitespace-pre-wrap text-muted-foreground">
                {templateRow.body_text}
              </p>
            )}
          </div>

          {persistedMeta.headerMediaUrl && (
            <div className="flex items-center gap-3 rounded-lg border border-border bg-muted/30 p-2.5">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={persistedMeta.headerMediaUrl}
                alt="Submitted header media"
                className="h-14 w-14 rounded object-cover"
              />
              <div className="min-w-0 flex-1 text-xs">
                <p className="flex items-center gap-1 font-medium text-foreground">
                  <ImageIcon className="h-3.5 w-3.5 text-primary" />
                  Header Media
                </p>
                <a
                  href={persistedMeta.headerMediaUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="block truncate text-primary hover:underline"
                >
                  {persistedMeta.headerMediaUrl}
                </a>
              </div>
            </div>
          )}

          {Object.keys(persistedMeta.bodyMappings).length > 0 && (
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-muted-foreground">
                Body Parameters
              </p>
              <div className="space-y-1">
                {Object.entries(persistedMeta.bodyMappings).map(([key, map]) => (
                  <div
                    key={key}
                    className="flex items-center justify-between gap-2 rounded-md bg-muted/40 px-2.5 py-1.5 text-xs"
                  >
                    <span className="font-mono text-primary">{`{{${key}}}`}</span>
                    <span className="truncate text-foreground">
                      {map.type === 'static'
                        ? map.value
                        : `${map.type === 'field' ? 'Contact field' : 'Custom field'}: ${map.value}`}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {persistedMeta.discountCode && (
            <div className="flex items-center justify-between rounded-md bg-muted/40 px-2.5 py-1.5 text-xs">
              <span className="text-muted-foreground">Discount Code</span>
              <span className="font-mono font-semibold text-foreground">
                {persistedMeta.discountCode}
              </span>
            </div>
          )}

          {Object.keys(persistedMeta.buttonParams).length > 0 && (
            <div className="space-y-1">
              <p className="text-xs font-medium text-muted-foreground">
                Button Parameters
              </p>
              {Object.entries(persistedMeta.buttonParams).map(([idx, val]) => (
                <div
                  key={idx}
                  className="flex items-center justify-between rounded-md bg-muted/40 px-2.5 py-1.5 text-xs"
                >
                  <span className="text-muted-foreground">
                    Button #{Number(idx) + 1}
                  </span>
                  <span className="font-mono text-foreground">{val}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Reply-Routing Configuration */}
        <div className="space-y-3 rounded-xl border border-border bg-card p-4">
          <div className="flex items-center gap-2">
            <Reply className="h-4 w-4 text-primary" />
            <h2 className="text-sm font-semibold text-foreground">
              Reply-Routing Configuration
            </h2>
          </div>

          {!routing ? (
            <p className="text-xs text-muted-foreground">
              Standard workspace keyword routing (no custom broadcast reply
              route was configured on this campaign).
            </p>
          ) : (
            <div className="space-y-3">
              <div className="rounded-lg border border-border bg-muted/30 p-3">
                <p className="text-[11px] uppercase tracking-wider text-muted-foreground">
                  Default Reply Action (Unmapped Text)
                </p>
                <p className="mt-1 text-sm font-medium text-foreground">
                  {routing.defaultAction.type === 'start_flow'
                    ? `Start Flow → ${routing.defaultAction.flowName || flowNames.get(routing.defaultAction.flowId ?? '') || routing.defaultAction.flowId || '—'}`
                    : routing.defaultAction.type === 'assign_agent'
                      ? `Assign Agent → ${routing.defaultAction.agentName || agentNames.get(routing.defaultAction.agentId ?? '') || routing.defaultAction.agentId || '—'}`
                      : 'Use Workspace Keyword Routing'}
                </p>
              </div>

              {routing.buttonRoutes.length > 0 && (
                <div className="space-y-1.5">
                  <p className="text-xs font-medium text-muted-foreground">
                    Quick-Reply Button Routes
                  </p>
                  {routing.buttonRoutes.map((route) => (
                    <div
                      key={route.buttonIndex}
                      className="flex items-center justify-between gap-2 rounded-lg bg-muted/40 px-3 py-2 text-xs"
                    >
                      <span className="font-medium text-foreground">
                        &ldquo;{route.buttonText}&rdquo;
                      </span>
                      <span className="text-muted-foreground">
                        {route.action === 'default'
                          ? 'Default reply action'
                          : route.action === 'start_flow'
                            ? `Flow: ${route.flowName || flowNames.get(route.flowId ?? '') || route.flowId}`
                            : route.action === 'assign_agent'
                              ? `Agent: ${route.agentName || agentNames.get(route.agentId ?? '') || route.agentId}`
                              : 'Keyword routing'}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {persistedMeta.consentSummary && (
                <div className="rounded-lg border border-border/70 bg-muted/20 p-2.5 text-[11px] text-muted-foreground">
                  Consent summary at send time:{' '}
                  <strong className="text-foreground">
                    {persistedMeta.consentSummary.eligibleCount}
                  </strong>{' '}
                  eligible /{' '}
                  <strong className="text-amber-400">
                    {persistedMeta.consentSummary.suppressedCount}
                  </strong>{' '}
                  suppressed.
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* 3. Resulting Flow Executions & Resulting Conversations / Assignments */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Resulting Flow Executions */}
        <div className="rounded-xl border border-border bg-card">
          <div className="flex items-center justify-between border-b border-border px-4 py-3">
            <div className="flex items-center gap-2">
              <GitBranch className="h-4 w-4 text-primary" />
              <h2 className="text-sm font-semibold text-foreground">
                Resulting Flow Executions ({flowRuns.length})
              </h2>
            </div>
          </div>

          {flowRuns.length === 0 ? (
            <p className="p-6 text-center text-xs text-muted-foreground">
              No flow executions triggered by recipients of this broadcast yet.
            </p>
          ) : (
            <div className="divide-y divide-border">
              {flowRuns.map((run) => (
                <div
                  key={run.id}
                  className="flex items-center justify-between gap-3 px-4 py-3 text-xs"
                >
                  <div className="min-w-0">
                    <p className="truncate font-medium text-foreground">
                      {run.flow?.name ?? flowNames.get(run.flow_id) ?? 'Flow'}
                    </p>
                    <p className="truncate text-muted-foreground">
                      {run.contact?.name || run.contact?.phone || 'Unknown'} ·{' '}
                      {new Date(run.started_at).toLocaleString()}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="rounded-full border border-border bg-muted px-2 py-0.5 text-[10px] font-medium uppercase text-foreground">
                      {run.status}
                    </span>
                    <Link
                      href={`/flows/${run.flow_id}/runs`}
                      className="inline-flex items-center gap-1 text-primary hover:underline"
                    >
                      Runs
                      <ExternalLink className="h-3 w-3" />
                    </Link>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Resulting Conversations & Assignments */}
        <div className="rounded-xl border border-border bg-card">
          <div className="flex items-center justify-between border-b border-border px-4 py-3">
            <div className="flex items-center gap-2">
              <UserCheck className="h-4 w-4 text-primary" />
              <h2 className="text-sm font-semibold text-foreground">
                Resulting Conversations &amp; Assignments ({conversations.length})
              </h2>
            </div>
          </div>

          {conversations.length === 0 ? (
            <p className="p-6 text-center text-xs text-muted-foreground">
              No active conversations updated from this broadcast yet.
            </p>
          ) : (
            <div className="divide-y divide-border">
              {conversations.map((conv) => {
                const assignee = conv.assigned_agent_id
                  ? agentNames.get(conv.assigned_agent_id) ?? 'Assigned'
                  : 'Unassigned';
                return (
                  <div
                    key={conv.id}
                    className="flex items-center justify-between gap-3 px-4 py-3 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-medium text-foreground">
                        {conv.contact?.name || conv.contact?.phone || 'Contact'}
                      </p>
                      <p className="truncate text-muted-foreground">
                        {conv.last_message_text || 'No recent message'}
                      </p>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px]">
                        <span className="rounded bg-muted px-1.5 py-0.5 uppercase text-foreground">
                          {conv.status}
                        </span>
                        <span className="rounded bg-muted px-1.5 py-0.5 text-muted-foreground">
                          Agent: {assignee}
                        </span>
                        {conv.handling_mode && (
                          <span className="rounded bg-primary/10 px-1.5 py-0.5 uppercase text-primary">
                            {conv.handling_mode}
                          </span>
                        )}
                      </div>
                    </div>
                    <Link
                      href={`/inbox?c=${conv.id}`}
                      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
                    >
                      Open
                      <ExternalLink className="h-3 w-3" />
                    </Link>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* 4. Recipients & Recipient-level Errors Table */}
      <div className="rounded-xl border border-border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
          <h2 className="text-sm font-medium text-foreground">
            Recipients &amp; Delivery / Routing Logs ({filteredRecipients.length}
            {statusFilter !== 'all' ? ` of ${recipients.length}` : ''})
          </h2>
          <div className="flex items-center gap-2">
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="outline"
                    size="sm"
                    className="border-border text-muted-foreground hover:bg-muted"
                  />
                }
              >
                <Filter className="h-3.5 w-3.5" />
                {statusFilter === 'all'
                  ? 'All statuses'
                  : getRecipientStatus(statusFilter).label}
                <ChevronDown className="h-3 w-3" />
              </DropdownMenuTrigger>
              <DropdownMenuContent className="border-border bg-popover">
                <DropdownMenuItem
                  onClick={() => setStatusFilter('all')}
                  className={
                    statusFilter === 'all'
                      ? 'text-primary'
                      : 'text-popover-foreground'
                  }
                >
                  All statuses
                </DropdownMenuItem>
                {RECIPIENT_STATUSES.map((s) => (
                  <DropdownMenuItem
                    key={s}
                    onClick={() => setStatusFilter(s)}
                    className={
                      statusFilter === s
                        ? 'text-primary'
                        : 'text-popover-foreground'
                    }
                  >
                    {getRecipientStatus(s).label}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>

            <Button
              variant="outline"
              size="sm"
              onClick={handleExport}
              disabled={recipients.length === 0}
              className="border-border text-muted-foreground hover:bg-muted"
            >
              <Download className="h-3.5 w-3.5" />
              Export CSV
            </Button>
          </div>
        </div>

        {filteredRecipients.length === 0 ? (
          <div className="flex h-32 items-center justify-center">
            <p className="text-sm text-muted-foreground">
              {recipients.length === 0
                ? 'No recipients found.'
                : 'No recipients match this filter.'}
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="border-border hover:bg-transparent">
                  <TableHead className="text-muted-foreground">Contact</TableHead>
                  <TableHead className="text-muted-foreground">Phone</TableHead>
                  <TableHead className="text-muted-foreground">Status</TableHead>
                  <TableHead className="text-muted-foreground">
                    Message ID
                  </TableHead>
                  <TableHead className="text-muted-foreground">
                    Sent / Read
                  </TableHead>
                  <TableHead className="text-muted-foreground">
                    Reply Route
                  </TableHead>
                  <TableHead className="text-muted-foreground">Error</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredRecipients.map((recipient) => {
                  const rStatus = getRecipientStatus(recipient.status);
                  const routeLabel =
                    recipient.routing_decision ?? recipient.reply_route ?? null;
                  return (
                    <TableRow key={recipient.id} className="border-border">
                      <TableCell className="font-medium text-foreground">
                        {recipient.contact?.name ?? 'Unknown'}
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {recipient.contact?.phone ?? '-'}
                      </TableCell>
                      <TableCell>
                        <span
                          className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${rStatus.classes}`}
                        >
                          {rStatus.label}
                        </span>
                      </TableCell>
                      <TableCell className="max-w-[140px] truncate font-mono text-[11px] text-muted-foreground">
                        {recipient.whatsapp_message_id ?? '-'}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        <div>
                          {recipient.sent_at
                            ? new Date(recipient.sent_at).toLocaleString()
                            : '-'}
                        </div>
                        {recipient.read_at && (
                          <div className="text-[10px] text-blue-400">
                            Read {new Date(recipient.read_at).toLocaleString()}
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {routeLabel ? (
                          <span className="rounded bg-indigo-500/10 px-1.5 py-0.5 text-[11px] text-indigo-300">
                            {routeLabel}
                          </span>
                        ) : recipient.replied_at ? (
                          <span>
                            Replied{' '}
                            {new Date(recipient.replied_at).toLocaleTimeString()}
                          </span>
                        ) : (
                          '-'
                        )}
                      </TableCell>
                      <TableCell className="max-w-xs text-xs text-red-400">
                        {(recipient.failure_code ?? recipient.error_code) && (
                          <span className="mr-1 rounded bg-red-500/10 px-1 py-0.5 font-mono text-[10px]">
                            {recipient.failure_code ?? recipient.error_code}
                          </span>
                        )}
                        <span className="break-words">
                          {recipient.error_message ?? '-'}
                        </span>
                        {(recipient.failure_code ?? recipient.error_code) ===
                          '131049' && (
                          <p className="mt-0.5 text-[10px] text-amber-400/90">
                            Meta per-user marketing cap
                            {recipient.retry_count && recipient.retry_count > 0
                              ? ` · Retried ${recipient.retry_count}×`
                              : ''}
                          </p>
                        )}
                        {recipient.next_retry_at && (
                          <p className="mt-0.5 text-[10px] text-muted-foreground">
                            Next auto-retry:{' '}
                            {new Date(recipient.next_retry_at).toLocaleString()}
                          </p>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </div>
    </div>
  );
}
