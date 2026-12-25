'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { toast } from 'sonner';
import type { MessageTemplate } from '@/types';
import { Step1ChooseTemplate } from '@/components/broadcasts/step1-choose-template';
import { Step2Content } from '@/components/broadcasts/step2-content';
import { Step3AudienceRouting } from '@/components/broadcasts/step3-audience-routing';
import { Step4PreviewConfirm } from '@/components/broadcasts/step4-preview-confirm';
import { useBroadcastComposerSend } from '@/hooks/use-broadcast-composer-send';
import type {
  BroadcastComposerState,
  ConsentSuppressionSummary,
} from '@/lib/broadcasts/composer';
import { Check } from 'lucide-react';

const STEPS = [
  { label: 'Template', key: 'template' },
  { label: 'Content', key: 'content' },
  { label: 'Audience & Routing', key: 'audience' },
  { label: 'Preview & Confirm', key: 'confirm' },
] as const;

export default function NewBroadcastPage() {
  const router = useRouter();
  const { accountId } = useAuth();
  const { submitBroadcast, isProcessing, progress } = useBroadcastComposerSend();

  const [currentStep, setCurrentStep] = useState(0);
  const [consentSummary, setConsentSummary] =
    useState<ConsentSuppressionSummary | null>(null);

  const [state, setState] = useState<BroadcastComposerState>({
    name: '',
    template: null,
    languageFilter: 'all',
    headerMediaUrl: '',
    headerText: '',
    variables: {},
    discountCode: '',
    buttonParams: {},
    audience: { type: 'all', allowServiceRecovery: false },
    replyRouting: {
      defaultAction: { type: 'keyword_routing' },
      buttonRoutes: [],
    },
    whatsappConfigId: '',
    autoRetry131049: true,
    autoRetryDays: 3,
  });

  function handleSelectTemplate(nextTemplate: MessageTemplate) {
    setState((prev) => {
      const switched = prev.template?.id !== nextTemplate.id;
      return {
        ...prev,
        template: nextTemplate,
        ...(switched
          ? {
              headerMediaUrl: nextTemplate.header_media_url ?? '',
              headerText: '',
              variables: {},
              buttonParams: {},
              replyRouting: {
                defaultAction: prev.replyRouting.defaultAction,
                buttonRoutes: [],
              },
            }
          : {}),
      };
    });
  }

  async function handleSend() {
    try {
      const broadcastId = await submitBroadcast(state);
      router.push(`/broadcasts/${broadcastId}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Broadcast failed';
      console.error('Broadcast failed:', err);
      toast.error(message);
    }
  }

  async function handleSaveDraft() {
    if (!state.template || !state.name.trim()) {
      toast.error('Give the broadcast a name before saving a draft.');
      return;
    }
    const supabase = createClient();
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const user = session?.user;
    if (!user) {
      toast.error('Not signed in.');
      return;
    }
    if (!accountId) {
      toast.error('Your profile is not linked to an account.');
      return;
    }

    const { error } = await supabase.from('broadcasts').insert({
      user_id: user.id,
      account_id: accountId,
      whatsapp_config_id: state.whatsappConfigId || undefined,
      name: state.name.trim(),
      template_name: state.template.name,
      template_language: state.template.language ?? 'en_US',
      template_variables: {
        variables: state.variables,
        headerMediaUrl: state.headerMediaUrl.trim() || undefined,
        headerText: state.headerText.trim() || undefined,
        discountCode: state.discountCode.trim() || undefined,
        buttonParams: state.buttonParams,
        replyRouting: state.replyRouting,
      },
      audience_filter: {
        type: state.audience.type,
        tagIds: state.audience.tagIds,
        customField: state.audience.customField,
        excludeTagIds: state.audience.excludeTagIds,
        allowServiceRecovery: Boolean(state.audience.allowServiceRecovery),
        consentSummary,
        replyRouting: state.replyRouting,
      },
      status: 'draft',
      auto_retry_131049:
        state.template.category.toLowerCase() === 'marketing' &&
        Boolean(state.autoRetry131049),
      auto_retry_until:
        state.template.category.toLowerCase() === 'marketing' &&
        state.autoRetry131049
          ? new Date(
              Date.now() +
                Math.min(7, Math.max(1, Math.round(state.autoRetryDays ?? 3))) *
                  24 *
                  60 *
                  60 *
                  1000,
            ).toISOString()
          : null,
      total_recipients: consentSummary?.eligibleCount ?? 0,
      sent_count: 0,
      delivered_count: 0,
      read_count: 0,
      replied_count: 0,
      failed_count: 0,
    });

    if (error) {
      toast.error(`Failed to save draft: ${error.message}`);
      return;
    }
    toast.success('Draft saved');
    router.push('/broadcasts');
  }

  return (
    <div className="mx-auto max-w-5xl space-y-8">
      <div>
        <h1 className="text-2xl font-bold text-foreground">New Broadcast</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Compose a consent-safe WhatsApp template broadcast with dynamic
          content and reply routing.
        </p>
      </div>

      {/* 4-Step Indicator */}
      <div className="flex items-center justify-between">
        {STEPS.map((step, index) => {
          const isActive = index === currentStep;
          const isCompleted = index < currentStep;

          return (
            <div key={step.key} className="flex flex-1 items-center">
              <button
                type="button"
                disabled={index > currentStep}
                onClick={() => {
                  if (index < currentStep) setCurrentStep(index);
                }}
                className="flex items-center gap-2 disabled:cursor-default"
              >
                <div
                  className={`flex h-8 w-8 items-center justify-center rounded-full text-xs font-medium transition-all ${
                    isCompleted
                      ? 'bg-primary text-primary-foreground'
                      : isActive
                        ? 'border-2 border-primary bg-primary/10 text-primary'
                        : 'border border-border bg-muted text-muted-foreground'
                  }`}
                >
                  {isCompleted ? <Check className="h-4 w-4" /> : index + 1}
                </div>
                <span
                  className={`hidden text-sm font-medium sm:block ${
                    isActive
                      ? 'text-foreground'
                      : isCompleted
                        ? 'text-primary'
                        : 'text-muted-foreground'
                  }`}
                >
                  {step.label}
                </span>
              </button>
              {index < STEPS.length - 1 && (
                <div
                  className={`mx-3 h-px flex-1 ${
                    index < currentStep ? 'bg-primary' : 'bg-muted'
                  }`}
                />
              )}
            </div>
          );
        })}
      </div>

      {/* Step Content */}
      <div className="relative min-h-[420px]">
        <div
          className="transition-all duration-300 ease-in-out"
          style={{
            opacity: isProcessing ? 0.6 : 1,
            pointerEvents: isProcessing ? 'none' : 'auto',
          }}
        >
          {currentStep === 0 && (
            <Step1ChooseTemplate
              selectedTemplate={state.template}
              languageFilter={state.languageFilter}
              onLanguageFilterChange={(lang) =>
                setState((prev) => ({ ...prev, languageFilter: lang }))
              }
              onSelect={handleSelectTemplate}
              onNext={() => setCurrentStep(1)}
              onBack={() => router.push('/broadcasts')}
            />
          )}

          {currentStep === 1 && state.template && (
            <Step2Content
              template={state.template}
              headerMediaUrl={state.headerMediaUrl}
              onHeaderMediaUrlChange={(url) =>
                setState((prev) => ({ ...prev, headerMediaUrl: url }))
              }
              headerText={state.headerText}
              onHeaderTextChange={(text) =>
                setState((prev) => ({ ...prev, headerText: text }))
              }
              variables={state.variables}
              onVariablesChange={(variables) =>
                setState((prev) => ({ ...prev, variables }))
              }
              discountCode={state.discountCode}
              onDiscountCodeChange={(discountCode) =>
                setState((prev) => ({ ...prev, discountCode }))
              }
              buttonParams={state.buttonParams}
              onButtonParamsChange={(buttonParams) =>
                setState((prev) => ({ ...prev, buttonParams }))
              }
              onNext={() => setCurrentStep(2)}
              onBack={() => setCurrentStep(0)}
            />
          )}

          {currentStep === 2 && state.template && (
            <Step3AudienceRouting
              template={state.template}
              audience={state.audience}
              onAudienceChange={(audience) =>
                setState((prev) => ({ ...prev, audience }))
              }
              replyRouting={state.replyRouting}
              onReplyRoutingChange={(replyRouting) =>
                setState((prev) => ({ ...prev, replyRouting }))
              }
              onSummaryChange={setConsentSummary}
              onNext={() => setCurrentStep(3)}
              onBack={() => setCurrentStep(1)}
            />
          )}

          {currentStep === 3 && state.template && (
            <Step4PreviewConfirm
              state={state}
              onNameChange={(name) => setState((prev) => ({ ...prev, name }))}
              onWhatsappConfigIdChange={(whatsappConfigId) =>
                setState((prev) => ({ ...prev, whatsappConfigId }))
              }
              onAutoRetryChange={(autoRetry131049) =>
                setState((prev) => ({ ...prev, autoRetry131049 }))
              }
              onAutoRetryDaysChange={(autoRetryDays) =>
                setState((prev) => ({ ...prev, autoRetryDays }))
              }
              consentSummary={consentSummary}
              onJumpToStep={(step) => setCurrentStep(step)}
              onSend={handleSend}
              onSaveDraft={handleSaveDraft}
              onBack={() => setCurrentStep(2)}
              isProcessing={isProcessing}
              progress={progress}
            />
          )}
        </div>
      </div>
    </div>
  );
}
