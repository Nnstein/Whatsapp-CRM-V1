'use client';

import { useEffect, useMemo, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import type { Contact, WhatsAppConfig } from '@/types';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Copy,
  ExternalLink,
  FileText,
  Loader2,
  Phone,
  RefreshCw,
  Reply,
  Save,
  Send,
  Smartphone,
  Users,
  Video,
} from 'lucide-react';
import {
  formatLanguageLabel,
  renderBroadcastPreview,
  validateBroadcastComposer,
  type BroadcastComposerState,
  type ConsentSuppressionSummary,
} from '@/lib/broadcasts/composer';

interface Step4PreviewConfirmProps {
  state: BroadcastComposerState;
  onNameChange: (name: string) => void;
  onWhatsappConfigIdChange: (id: string) => void;
  onAutoRetryChange?: (enabled: boolean) => void;
  onAutoRetryDaysChange?: (days: number) => void;
  consentSummary: ConsentSuppressionSummary | null;
  onJumpToStep: (step: number) => void;
  onSend: () => void;
  onSaveDraft: () => void;
  onBack: () => void;
  isProcessing: boolean;
  progress: number;
}

const SAMPLE_CONTACT_EN: Partial<Contact> = {
  name: 'Sara Al-Mutairi',
  phone: '+96550001234',
  email: 'sara@example.com',
  company: 'Bellapierre',
};

const SAMPLE_CONTACT_AR: Partial<Contact> = {
  name: 'سارة المطيري',
  phone: '+96550001234',
  email: 'sara@example.com',
  company: 'بيلا بيير',
};

export function Step4PreviewConfirm({
  state,
  onNameChange,
  onWhatsappConfigIdChange,
  onAutoRetryChange,
  onAutoRetryDaysChange,
  consentSummary,
  onJumpToStep,
  onSend,
  onSaveDraft,
  onBack,
  isProcessing,
  progress,
}: Step4PreviewConfirmProps) {
  const [showConfirm, setShowConfirm] = useState(false);
  const [confirmedChecked, setConfirmedChecked] = useState(false);
  const [whatsappNumbers, setWhatsappNumbers] = useState<WhatsAppConfig[]>([]);
  const [sampleContact, setSampleContact] = useState<Partial<Contact> | null>(
    null,
  );
  const [sampleCustomValues, setSampleCustomValues] = useState<
    Map<string, string>
  >(new Map());

  const template = state.template!;
  const eligibleCount = consentSummary?.eligibleCount ?? 0;

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/account/whatsapp-numbers');
        const data = await res.json();
        if (!cancelled && res.ok && Array.isArray(data.whatsapp_numbers)) {
          setWhatsappNumbers(data.whatsapp_numbers);
          if (!state.whatsappConfigId && data.whatsapp_numbers.length > 0) {
            const def =
              data.whatsapp_numbers.find((n: WhatsAppConfig) => n.is_default) ??
              data.whatsapp_numbers[0];
            if (def) onWhatsappConfigIdChange(def.id);
          }
        }
      } catch {
        // non-fatal
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Load one real contact to render an authentic preview
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const supabase = createClient();
      const { data: contact } = await supabase
        .from('contacts')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (cancelled) return;
      if (contact) {
        setSampleContact(contact as Contact);
        const { data: customVals } = await supabase
          .from('contact_custom_values')
          .select('custom_field_id, value')
          .eq('contact_id', contact.id);
        if (!cancelled) {
          const map = new Map<string, string>();
          for (const r of customVals ?? []) {
            map.set(r.custom_field_id, r.value ?? '');
          }
          setSampleCustomValues(map);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const preview = useMemo(() => {
    const isAr = (template.language ?? '').toLowerCase().startsWith('ar');
    const contactForPreview =
      sampleContact ?? (isAr ? SAMPLE_CONTACT_AR : SAMPLE_CONTACT_EN);
    return renderBroadcastPreview(
      template,
      {
        headerMediaUrl: state.headerMediaUrl,
        headerText: state.headerText,
        variables: state.variables,
        buttonParams: state.buttonParams,
      },
      contactForPreview,
      sampleCustomValues,
    );
  }, [
    template,
    state.headerMediaUrl,
    state.headerText,
    state.variables,
    state.buttonParams,
    sampleContact,
    sampleCustomValues,
  ]);

  const validationIssues = useMemo(
    () => validateBroadcastComposer(state, eligibleCount),
    [state, eligibleCount],
  );

  const canSend =
    validationIssues.length === 0 && confirmedChecked && !isProcessing;

  const defaultRouteLabel =
    state.replyRouting.defaultAction.type === 'start_flow'
      ? `Start flow: ${state.replyRouting.defaultAction.flowName ?? state.replyRouting.defaultAction.flowId ?? 'Not selected'}`
      : state.replyRouting.defaultAction.type === 'assign_agent'
        ? `Assign agent: ${state.replyRouting.defaultAction.agentName ?? state.replyRouting.defaultAction.agentId ?? 'Not selected'}`
        : 'Use keyword routing';

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-foreground">
          Step 4: Preview &amp; Final Confirmation
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Inspect the exact {preview.isRtl ? 'Arabic (RTL)' : 'English'} mobile
          preview, verify every parameter and route, then confirm to send.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
        {/* Left column: Campaign details, validation, summary, explicit confirmation */}
        <div className="space-y-4">
          {/* Broadcast Name */}
          <div className="rounded-xl border border-border bg-card/50 p-4">
            <label className="mb-1.5 block text-sm font-medium text-foreground">
              Broadcast Campaign Name
            </label>
            <Input
              value={state.name}
              onChange={(e) => onNameChange(e.target.value)}
              placeholder="e.g. Ramadan VIP Offer — Arabic"
              className="border-border bg-muted text-foreground"
            />
          </div>

          {/* Sender WhatsApp Number */}
          {whatsappNumbers.length > 0 && (
            <div className="space-y-1.5 rounded-xl border border-border bg-card/50 p-4">
              <label className="block text-sm font-medium text-foreground">
                Send From WhatsApp Number
              </label>
              <select
                value={state.whatsappConfigId}
                onChange={(e) => onWhatsappConfigIdChange(e.target.value)}
                className="h-9 w-full rounded-lg border border-border bg-muted px-3 text-sm text-foreground"
              >
                {whatsappNumbers.map((num) => (
                  <option key={num.id} value={num.id}>
                    {num.label} ({num.phone_number_id})
                    {num.is_default ? ' — Default' : ''}
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Missing-parameter validation checklist */}
          <div
            className={`rounded-xl border p-4 ${
              validationIssues.length === 0
                ? 'border-emerald-500/30 bg-emerald-500/5'
                : 'border-red-500/30 bg-red-500/10'
            }`}
          >
            {validationIssues.length === 0 ? (
              <div className="flex items-center gap-2 text-sm font-medium text-emerald-400">
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                <span>
                  All required template parameters, media, audience, and reply
                  routes are valid.
                </span>
              </div>
            ) : (
              <div className="space-y-2">
                <div className="flex items-center gap-2 text-sm font-semibold text-red-400">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  <span>
                    Submission blocked — fix {validationIssues.length} item(s):
                  </span>
                </div>
                <ul className="space-y-1.5 text-xs text-red-300">
                  {validationIssues.map((issue) => (
                    <li
                      key={issue.field}
                      className="flex items-center justify-between gap-2"
                    >
                      <span>• {issue.message}</span>
                      {issue.step < 3 && (
                        <button
                          type="button"
                          onClick={() => onJumpToStep(issue.step)}
                          className="shrink-0 underline hover:text-white"
                        >
                          Fix (Step {issue.step + 1})
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          {/* Recipient Count & Routing Summary */}
          <div className="space-y-3 rounded-xl border border-border bg-card p-4">
            <h3 className="text-sm font-semibold text-foreground">
              Campaign Summary
            </h3>
            <dl className="grid grid-cols-2 gap-3 text-xs">
              <div>
                <dt className="text-muted-foreground">Approved Template</dt>
                <dd className="mt-0.5 font-medium text-foreground">
                  {template.name}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Language &amp; Category</dt>
                <dd className="mt-0.5 font-medium text-foreground">
                  {formatLanguageLabel(template.language)} · {template.category}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Eligible Recipients</dt>
                <dd className="mt-0.5 flex items-center gap-1.5 font-semibold text-emerald-400">
                  <Users className="h-3.5 w-3.5" />
                  {eligibleCount.toLocaleString()}
                  {consentSummary && consentSummary.suppressedCount > 0 && (
                    <span className="font-normal text-muted-foreground">
                      ({consentSummary.suppressedCount.toLocaleString()}{' '}
                      suppressed)
                    </span>
                  )}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Default Reply Route</dt>
                <dd className="mt-0.5 font-medium text-foreground">
                  {defaultRouteLabel}
                </dd>
              </div>
            </dl>

            {state.replyRouting.buttonRoutes.length > 0 && (
              <div className="border-t border-border pt-2.5">
                <p className="mb-1.5 text-[11px] font-medium text-muted-foreground">
                  Button Reply Routes
                </p>
                <div className="space-y-1 text-xs">
                  {state.replyRouting.buttonRoutes.map((r) => (
                    <div
                      key={r.buttonIndex}
                      className="flex items-center justify-between gap-2"
                    >
                      <span className="font-medium text-foreground">
                        &ldquo;{r.buttonText}&rdquo;
                      </span>
                      <span className="text-muted-foreground">
                        {r.action === 'default'
                          ? 'Default reply action'
                          : r.action === 'start_flow'
                            ? `Flow: ${r.flowName ?? r.flowId}`
                            : r.action === 'assign_agent'
                              ? `Agent: ${r.agentName ?? r.agentId}`
                              : 'Keyword routing'}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Meta 131049 Auto-Retry Settings (Marketing templates only) */}
          {(template.category ?? '').toLowerCase() === 'marketing' && (
            <div className="space-y-3 rounded-xl border border-border bg-card/50 p-4">
              <label className="flex cursor-pointer items-start gap-3">
                <Checkbox
                  checked={Boolean(state.autoRetry131049)}
                  onCheckedChange={(checked) =>
                    onAutoRetryChange?.(checked === true)
                  }
                  className="mt-0.5"
                />
                <div className="space-y-1">
                  <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                    <RefreshCw className="h-3.5 w-3.5 text-primary" />
                    Auto-retry Meta Error 131049 (Per-user marketing cap)
                  </span>
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    Automatically resend to recipients throttled by Meta using
                    spaced backoff (24h → 36h → 48h). Stops on delivery, opt-out,
                    or deadline. US (+1) numbers are excluded.
                  </p>
                </div>
              </label>

              {state.autoRetry131049 && (
                <div className="flex flex-wrap items-center gap-2 pl-7">
                  <span className="text-[11px] text-muted-foreground">
                    Retry window:
                  </span>
                  {[1, 3, 5, 7].map((days) => {
                    const active = (state.autoRetryDays ?? 3) === days;
                    return (
                      <button
                        key={days}
                        type="button"
                        onClick={() => onAutoRetryDaysChange?.(days)}
                        className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                          active
                            ? 'border-primary bg-primary/10 text-primary'
                            : 'border-border bg-background text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        {days} {days === 1 ? 'day' : 'days'}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Explicit Final Confirmation Checkbox */}
          <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-border bg-card/50 p-4">
            <Checkbox
              checked={confirmedChecked}
              onCheckedChange={(checked) => setConfirmedChecked(checked === true)}
              className="mt-0.5"
            />
            <span className="text-xs leading-relaxed text-foreground">
              I have verified the{' '}
              <strong>{preview.isRtl ? 'Arabic' : 'English'}</strong> mobile
              preview, image, variable order, discount text, buttons, and reply
              routing, and confirm sending to{' '}
              <strong>{eligibleCount.toLocaleString()}</strong> eligible
              recipient(s).
            </span>
          </label>

          {/* Processing progress */}
          {isProcessing && (
            <div className="rounded-xl border border-primary/20 bg-primary/5 p-4">
              <div className="mb-2 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Loader2 className="h-4 w-4 animate-spin text-primary" />
                  <p className="text-sm font-medium text-foreground">
                    Sending broadcast…
                  </p>
                </div>
                <span className="text-xs font-medium text-primary">
                  {progress}%
                </span>
              </div>
              <div className="h-1.5 w-full rounded-full bg-muted">
                <div
                  className="h-1.5 rounded-full bg-primary transition-all duration-300"
                  style={{ width: `${progress}%` }}
                />
              </div>
            </div>
          )}
        </div>

        {/* Right column: English or Arabic Mobile Preview */}
        <div className="space-y-2">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
              <Smartphone className="h-3.5 w-3.5 text-primary" />
              Mobile Preview ({preview.isRtl ? 'Arabic · RTL' : 'English · LTR'})
            </span>
            <span>WhatsApp</span>
          </div>

          <div className="mx-auto w-full max-w-[320px] rounded-[28px] border-4 border-zinc-800 bg-[#0b141a] p-3 shadow-xl">
            {/* Phone top bar */}
            <div className="mb-3 flex items-center justify-between border-b border-white/10 pb-2 text-[11px] text-white/70">
              <span className="font-medium text-white">Prima Business</span>
              <span>Now</span>
            </div>

            {/* Message bubble */}
            <div
              dir={preview.isRtl ? 'rtl' : 'ltr'}
              className="overflow-hidden rounded-xl bg-[#202c33] text-[#e9edef] shadow-md"
            >
              {/* Actual Header Image / Media / Text */}
              {preview.headerType === 'image' && preview.headerMediaUrl && (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={preview.headerMediaUrl}
                  alt="Broadcast header preview"
                  className="max-h-44 w-full object-cover"
                />
              )}
              {preview.headerType === 'video' && (
                <div className="flex h-28 items-center justify-center bg-black/40 text-xs text-white/80">
                  <Video className="mr-1.5 h-4 w-4" />
                  Video Header Attached
                </div>
              )}
              {preview.headerType === 'document' && (
                <div className="flex items-center gap-2 border-b border-white/10 bg-black/30 px-3 py-2.5 text-xs text-white/80">
                  <FileText className="h-4 w-4 text-primary" />
                  <span className="truncate">Document Attached</span>
                </div>
              )}
              {preview.headerType === 'text' && preview.headerText && (
                <div className="px-3 pt-2.5 text-xs font-bold text-white">
                  {preview.headerText}
                </div>
              )}

              {/* Substituted Body */}
              <div className="space-y-1.5 px-3 py-2.5">
                <p className="whitespace-pre-wrap text-[13px] leading-relaxed">
                  {preview.bodyText}
                </p>
                {preview.footerText && (
                  <p className="text-[11px] text-white/55">
                    {preview.footerText}
                  </p>
                )}
                <p className="text-right text-[10px] text-white/40">12:00 PM</p>
              </div>

              {/* Rendered Buttons */}
              {preview.buttons.length > 0 && (
                <div className="divide-y divide-white/10 border-t border-white/10">
                  {preview.buttons.map((btn, i) => (
                    <div
                      key={i}
                      className="flex flex-col items-center justify-center px-3 py-2 text-center"
                    >
                      <div className="flex items-center gap-1.5 text-xs font-medium text-[#53bdeb]">
                        {btn.type === 'QUICK_REPLY' && (
                          <Reply className="h-3.5 w-3.5" />
                        )}
                        {btn.type === 'URL' && (
                          <ExternalLink className="h-3.5 w-3.5" />
                        )}
                        {btn.type === 'COPY_CODE' && (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                        {btn.type === 'PHONE_NUMBER' && (
                          <Phone className="h-3.5 w-3.5" />
                        )}
                        <span>{btn.text}</span>
                      </div>
                      {btn.resolvedUrl && (
                        <span className="mt-0.5 max-w-full truncate text-[10px] text-white/45">
                          {btn.resolvedUrl}
                        </span>
                      )}
                      {btn.couponCode && (
                        <span className="mt-0.5 rounded bg-white/10 px-1.5 py-0.5 font-mono text-[10px] text-white/80">
                          {btn.couponCode}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Footer Actions */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4">
        <Button
          variant="outline"
          onClick={onBack}
          disabled={isProcessing}
          className="border-border text-muted-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
          Back
        </Button>

        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            onClick={onSaveDraft}
            disabled={!state.name.trim() || isProcessing}
            className="border-border text-muted-foreground hover:bg-muted disabled:opacity-50"
          >
            <Save className="h-4 w-4" />
            Save Draft
          </Button>

          <Dialog open={showConfirm} onOpenChange={setShowConfirm}>
            <DialogTrigger
              render={
                <Button
                  disabled={!canSend}
                  className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                />
              }
            >
              <Send className="h-4 w-4" />
              Send Broadcast ({eligibleCount.toLocaleString()})
            </DialogTrigger>
            <DialogContent className="border-border bg-popover sm:max-w-md">
              <DialogHeader>
                <DialogTitle className="text-popover-foreground">
                  Confirm Broadcast Dispatch
                </DialogTitle>
                <DialogDescription className="text-muted-foreground">
                  Send{' '}
                  <span className="font-medium text-popover-foreground">
                    {template.name}
                  </span>{' '}
                  ({formatLanguageLabel(template.language)}) to{' '}
                  <span className="font-medium text-popover-foreground">
                    {eligibleCount.toLocaleString()}
                  </span>{' '}
                  eligible recipient(s)? Replies will route via{' '}
                  <span className="font-medium text-popover-foreground">
                    {defaultRouteLabel}
                  </span>
                  . This action cannot be undone.
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button
                  variant="outline"
                  onClick={() => setShowConfirm(false)}
                  className="border-border text-muted-foreground"
                >
                  Cancel
                </Button>
                <Button
                  onClick={() => {
                    setShowConfirm(false);
                    onSend();
                  }}
                  className="bg-primary text-primary-foreground hover:bg-primary/90"
                >
                  <Send className="h-4 w-4" />
                  Confirm &amp; Send
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </div>
      </div>
    </div>
  );
}
