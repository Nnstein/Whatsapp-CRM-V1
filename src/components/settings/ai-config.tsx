'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Loader2, Sparkles, CheckCircle2, Trash2, Eye, EyeOff } from 'lucide-react';
import { useAuth } from '@/hooks/use-auth';
import { canEditSettings } from '@/lib/auth/roles';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { SettingsPanelHead } from './settings-panel-head';
import { AiKnowledgeCard } from './ai-knowledge';
import { AI_PROVIDER_DEFAULT_MODEL, AI_PROVIDER_DEFAULT_BASE_URL } from '@/lib/ai/defaults';
import {
  DEFAULT_AUTO_ENRICH_RULES,
  normalizeAutoEnrichRules,
  type AiProvider,
  type AutoEnrichRules,
} from '@/lib/ai/types';

const MASKED_KEY = '••••••••••••••••';

const PROVIDER_LABEL: Record<AiProvider, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic (Claude)',
  google: 'Google Gemini',
  xai: 'xAI (Grok)',
  kimi: 'Moonshot AI (Kimi)',
  deepseek: 'DeepSeek',
  openrouter: 'OpenRouter',
  custom: 'Custom (OpenAI-compatible)',
};

const KEY_PLACEHOLDER: Record<AiProvider, string> = {
  openai: 'sk-...',
  anthropic: 'sk-ant-...',
  google: 'AIzaSy...',
  xai: 'xai-...',
  kimi: 'sk-...',
  deepseek: 'sk-...',
  openrouter: 'sk-or-v1-...',
  custom: 'API Key (or token)',
};

export function AiConfig() {
  const { accountId, accountRole, profileLoading } = useAuth();
  const canEdit = accountRole ? canEditSettings(accountRole) : false;

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [removing, setRemoving] = useState(false);

  const [configured, setConfigured] = useState(false);
  const [provider, setProvider] = useState<AiProvider>('openai');
  const [model, setModel] = useState(AI_PROVIDER_DEFAULT_MODEL.openai);
  const [baseUrl, setBaseUrl] = useState<string>(AI_PROVIDER_DEFAULT_BASE_URL.openai ?? '');
  const [embeddingsBaseUrl, setEmbeddingsBaseUrl] = useState<string>('');
  const [apiKey, setApiKey] = useState('');
  const [keyEdited, setKeyEdited] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [hasStoredKey, setHasStoredKey] = useState(false);
  const [embeddingsKey, setEmbeddingsKey] = useState('');
  const [embeddingsKeyEdited, setEmbeddingsKeyEdited] = useState(false);
  const [hasStoredEmbeddingsKey, setHasStoredEmbeddingsKey] = useState(false);
  const [systemPrompt, setSystemPrompt] = useState('');
  const [isActive, setIsActive] = useState(false);
  const [autoReplyEnabled, setAutoReplyEnabled] = useState(false);
  const [maxPerConversation, setMaxPerConversation] = useState(3);
  const [autoEnrichEnabled, setAutoEnrichEnabled] = useState(true);
  const [maxEnrichMessages, setMaxEnrichMessages] = useState(5);
  const [autoEnrichRules, setAutoEnrichRules] = useState<AutoEnrichRules>({
    ...DEFAULT_AUTO_ENRICH_RULES,
    allowedIntentTags: [],
  });
  const [allowedTagsInput, setAllowedTagsInput] = useState('');

  const loadedAccountIdRef = useRef<string | null>(null);

  const fetchConfig = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/ai/config');
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error ?? 'Failed to load AI configuration');
        return;
      }
      if (data.configured) {
        setConfigured(true);
        const prov = data.provider as AiProvider;
        setProvider(prov);
        setModel(data.model);
        setBaseUrl(data.base_url ?? AI_PROVIDER_DEFAULT_BASE_URL[prov] ?? '');
        setEmbeddingsBaseUrl(data.embeddings_base_url ?? '');
        setSystemPrompt(data.system_prompt ?? '');
        setIsActive(data.is_active);
        setAutoReplyEnabled(data.auto_reply_enabled);
        setMaxPerConversation(data.auto_reply_max_per_conversation ?? 3);
        setAutoEnrichEnabled(data.auto_enrich_contacts_enabled !== false);
        setMaxEnrichMessages(data.auto_enrich_max_messages ?? 5);
        const rules = normalizeAutoEnrichRules(data.auto_enrich_rules);
        setAutoEnrichRules(rules);
        setAllowedTagsInput(rules.allowedIntentTags.join(', '));
        setHasStoredKey(Boolean(data.has_key));
        setApiKey(data.has_key ? MASKED_KEY : '');
        setKeyEdited(false);
        setHasStoredEmbeddingsKey(Boolean(data.has_embeddings_key));
        setEmbeddingsKey(data.has_embeddings_key ? MASKED_KEY : '');
        setEmbeddingsKeyEdited(false);
      }
    } catch {
      toast.error('Failed to load AI configuration');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!accountId || loadedAccountIdRef.current === accountId) return;
    loadedAccountIdRef.current = accountId;
    void fetchConfig();
  }, [accountId, fetchConfig]);

  const handleProviderChange = (next: AiProvider) => {
    setProvider(next);
    const isDefaultModel =
      Object.values(AI_PROVIDER_DEFAULT_MODEL).includes(model) ||
      model.trim() === '';
    if (isDefaultModel) setModel(AI_PROVIDER_DEFAULT_MODEL[next]);
    setBaseUrl(AI_PROVIDER_DEFAULT_BASE_URL[next] ?? '');
  };

  const keyPayload = () => (keyEdited ? apiKey.trim() : undefined);

  const embeddingsKeyPayload = () =>
    embeddingsKeyEdited ? embeddingsKey.trim() || null : undefined;

  const parseAllowedTags = (raw: string): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(trimmed);
      if (out.length >= 50) break;
    }
    return out;
  };

  const buildBody = () => ({
    provider,
    model: model.trim(),
    base_url: baseUrl.trim() || null,
    embeddings_base_url: embeddingsBaseUrl.trim() || null,
    api_key: keyPayload(),
    embeddings_api_key: embeddingsKeyPayload(),
    system_prompt: systemPrompt.trim() || null,
    is_active: isActive,
    auto_reply_enabled: autoReplyEnabled,
    auto_reply_max_per_conversation: maxPerConversation,
    auto_enrich_contacts_enabled: autoEnrichEnabled,
    auto_enrich_max_messages: maxEnrichMessages,
    auto_enrich_rules: {
      ...autoEnrichRules,
      allowedIntentTags: parseAllowedTags(allowedTagsInput),
      customInstructions: autoEnrichRules.customInstructions?.trim() || null,
    },
  });

  const handleTest = async () => {
    setTesting(true);
    try {
      const res = await fetch('/api/ai/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider,
          model: model.trim(),
          base_url: baseUrl.trim() || null,
          embeddings_base_url: embeddingsBaseUrl.trim() || null,
          api_key: keyPayload(),
        }),
      });
      const data = await res.json();
      if (res.ok) toast.success('Key works — the provider responded.');
      else toast.error(data.error ?? 'The provider rejected the request.');
    } catch {
      toast.error('Could not reach the provider.');
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    if (!model.trim()) {
      toast.error('Enter a model name.');
      return;
    }
    if (provider === 'custom' && !baseUrl.trim()) {
      toast.error('Enter a Base URL for custom provider.');
      return;
    }
    if (!configured && !keyEdited) {
      toast.error('Enter your API key.');
      return;
    }
    setSaving(true);
    try {
      const res = await fetch('/api/ai/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildBody()),
      });
      const data = await res.json();
      if (res.ok) {
        if (data.warning) toast.warning(data.warning);
        else toast.success('AI assistant saved.');
        await fetchConfig();
      } else {
        toast.error(data.error ?? 'Failed to save.');
      }
    } catch {
      toast.error('Failed to save.');
    } finally {
      setSaving(false);
    }
  };

  const handleRemove = async () => {
    setRemoving(true);
    try {
      const res = await fetch('/api/ai/config', { method: 'DELETE' });
      if (res.ok) {
        toast.success('AI configuration removed.');
        setConfigured(false);
        setHasStoredKey(false);
        setApiKey('');
        setKeyEdited(false);
        setIsActive(false);
        setAutoReplyEnabled(false);
        setSystemPrompt('');
        setAutoEnrichRules({ ...DEFAULT_AUTO_ENRICH_RULES, allowedIntentTags: [] });
        setAllowedTagsInput('');
      } else {
        const data = await res.json();
        toast.error(data.error ?? 'Failed to remove.');
      }
    } catch {
      toast.error('Failed to remove.');
    } finally {
      setRemoving(false);
    }
  };

  if (loading || profileLoading) {
    return (
      <div className="flex items-center justify-center py-16 text-muted-foreground">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading…
      </div>
    );
  }

  const disabled = !canEdit || saving;

  return (
    <div>
      <SettingsPanelHead
        title="Agent setup"
        description="Bring your own AI provider key. wacrm supports OpenAI, Anthropic, Google Gemini, xAI (Grok), Moonshot (Kimi), DeepSeek, OpenRouter, and any custom OpenAI-compatible endpoint."
      />

      {!canEdit && (
        <p className="mb-4 rounded-md border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
          Only admins and owners can change the AI configuration.
        </p>
      )}

      <div className="space-y-6">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Sparkles className="h-4 w-4 text-primary" /> Provider & key
            </CardTitle>
            <CardDescription>
              Your key is encrypted at rest (AES-256-GCM) and never shown again after saving.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label>Provider</Label>
                <Select
                  value={provider}
                  onValueChange={(v) => handleProviderChange(v as AiProvider)}
                  disabled={disabled}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(Object.keys(PROVIDER_LABEL) as AiProvider[]).map((p) => (
                      <SelectItem key={p} value={p}>
                        {PROVIDER_LABEL[p]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-2">
                <Label htmlFor="ai-model">Model</Label>
                <Input
                  id="ai-model"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder={AI_PROVIDER_DEFAULT_MODEL[provider] || 'e.g. gpt-4o'}
                  disabled={disabled}
                />
              </div>
            </div>

            {provider !== 'anthropic' && (
              <div className="space-y-2">
                <Label htmlFor="ai-base-url">
                  Base URL{' '}
                  <span className="font-normal text-muted-foreground">
                    {provider === 'custom' ? '(required)' : '(optional API root override)'}
                  </span>
                </Label>
                <Input
                  id="ai-base-url"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder={
                    AI_PROVIDER_DEFAULT_BASE_URL[provider] || 'http://localhost:11434/v1'
                  }
                  disabled={disabled}
                />
                <p className="text-xs text-muted-foreground">
                  The API root endpoint. Appends <code>/chat/completions</code> automatically.
                </p>
              </div>
            )}

            <div className="space-y-2">
              <Label htmlFor="ai-key">API key</Label>
              <div className="flex gap-2">
                <div className="relative flex-1">
                  <Input
                    id="ai-key"
                    type={showKey ? 'text' : 'password'}
                    value={apiKey}
                    onChange={(e) => {
                      setApiKey(e.target.value);
                      setKeyEdited(true);
                    }}
                    onFocus={() => {
                      if (!keyEdited && hasStoredKey) {
                        setApiKey('');
                        setKeyEdited(true);
                      }
                    }}
                    placeholder={KEY_PLACEHOLDER[provider]}
                    disabled={disabled}
                    autoComplete="off"
                  />
                  <button
                    type="button"
                    onClick={() => setShowKey((s) => !s)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    tabIndex={-1}
                  >
                    {showKey ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </button>
                </div>
                <Button
                  variant="outline"
                  onClick={handleTest}
                  disabled={disabled || testing}
                >
                  {testing ? (
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  ) : (
                    <CheckCircle2 className="mr-2 h-4 w-4" />
                  )}
                  Test key
                </Button>
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="ai-embeddings-key">
                Embeddings key{' '}
                <span className="font-normal text-muted-foreground">
                  (optional — enables semantic knowledge-base search)
                </span>
              </Label>
              <Input
                id="ai-embeddings-key"
                type="password"
                value={embeddingsKey}
                onChange={(e) => {
                  setEmbeddingsKey(e.target.value);
                  setEmbeddingsKeyEdited(true);
                }}
                onFocus={() => {
                  if (!embeddingsKeyEdited && hasStoredEmbeddingsKey) {
                    setEmbeddingsKey('');
                    setEmbeddingsKeyEdited(true);
                  }
                }}
                placeholder="sk-..."
                disabled={disabled}
                autoComplete="off"
              />
              {provider !== 'anthropic' && (
                <div className="mt-2 space-y-1">
                  <Label htmlFor="ai-embeddings-base-url" className="text-xs text-muted-foreground">
                    Embeddings Base URL (optional override)
                  </Label>
                  <Input
                    id="ai-embeddings-base-url"
                    value={embeddingsBaseUrl}
                    onChange={(e) => setEmbeddingsBaseUrl(e.target.value)}
                    placeholder="https://api.openai.com/v1"
                    disabled={disabled}
                    className="h-8 text-xs"
                  />
                </div>
              )}
              <p className="text-xs text-muted-foreground">
                An OpenAI-compatible key used to embed your knowledge base (1536-dim vectors). Leave blank to use keyword search instead.
              </p>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Behaviour</CardTitle>
            <CardDescription>
              Tell the assistant about your business — products, tone, what it may and may not promise.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="rounded-md border border-border bg-muted/40 p-3 text-xs text-muted-foreground">
              <span className="font-medium text-foreground">
                Connected stores &amp; catalog are automatic:
              </span>{' '}
              Your AI agent already reads your connected store info, active
              product catalog (prices, sale prices, variants, stock, and
              descriptions), and knowledge base directly. Use the box below only
              for brand tone, policies, and escalation rules — no need to list
              your products manually.
            </div>
            <div className="space-y-2">
              <Label htmlFor="ai-prompt">Business context & instructions</Label>
              <Textarea
                id="ai-prompt"
                value={systemPrompt}
                onChange={(e) => setSystemPrompt(e.target.value)}
                placeholder="e.g. We are Acme, a coffee-equipment store. Be warm and concise. Never quote prices or delivery dates — hand off to a human for those."
                rows={5}
                disabled={disabled}
              />
            </div>

            <div className="flex items-center justify-between gap-4 rounded-md border border-border p-3">
              <div>
                <p className="text-sm font-medium text-foreground">
                  Enable AI assistant
                </p>
                <p className="text-xs text-muted-foreground">
                  Master switch. Turns on the “Draft with AI” button in the inbox.
                </p>
              </div>
              <Switch
                checked={isActive}
                onCheckedChange={setIsActive}
                disabled={disabled}
              />
            </div>

            <div className="flex items-center justify-between gap-4 rounded-md border border-border p-3">
              <div>
                <p className="text-sm font-medium text-foreground">
                  Auto-reply to inbound messages
                </p>
                <p className="text-xs text-muted-foreground">
                  The bot answers new inbound messages automatically (only when no flow handles them and no agent is assigned). Hands off to a human when it can’t help.
                </p>
              </div>
              <Switch
                checked={autoReplyEnabled}
                onCheckedChange={setAutoReplyEnabled}
                disabled={disabled}
              />
            </div>

            <div className="flex items-center justify-between gap-4">
              <div>
                <Label htmlFor="ai-max">Max auto-replies per conversation</Label>
                <p className="text-xs text-muted-foreground">
                  After this many bot replies in one thread, the bot stops and hands the conversation off to a human agent (with summary &amp; WhatsApp relay).
                </p>
              </div>
              <Input
                id="ai-max"
                type="number"
                min={1}
                max={20}
                value={maxPerConversation}
                onChange={(e) =>
                  setMaxPerConversation(
                    Math.min(20, Math.max(1, Number(e.target.value) || 1)),
                  )
                }
                disabled={disabled}
                className="w-20"
              />
            </div>

            {/* ── AI Contact Auto-Enrichment ── */}
            <div className="flex items-center justify-between gap-4 rounded-md border border-border p-3">
              <div>
                <p className="text-sm font-medium text-foreground">
                  AI Contact Auto-Enrichment
                </p>
                <p className="text-xs text-muted-foreground">
                  Automatically extract name, email, company, and intent tags from inbound messages and save them to the Contact Manager.
                </p>
              </div>
              <Switch
                id="ai-enrich-toggle"
                checked={autoEnrichEnabled}
                onCheckedChange={setAutoEnrichEnabled}
                disabled={disabled}
              />
            </div>

            <div className="flex items-center justify-between gap-4">
              <div>
                <Label htmlFor="ai-enrich-max">Max messages to analyse per conversation</Label>
                <p className="text-xs text-muted-foreground">
                  Enrichment stops after this many inbound messages (keeps AI costs bounded).
                </p>
              </div>
              <Input
                id="ai-enrich-max"
                type="number"
                min={1}
                max={20}
                value={maxEnrichMessages}
                onChange={(e) =>
                  setMaxEnrichMessages(
                    Math.min(20, Math.max(1, Number(e.target.value) || 1)),
                  )
                }
                disabled={disabled || !autoEnrichEnabled}
                className="w-20"
              />
            </div>

            <div className="space-y-4 rounded-md border border-border bg-muted/20 p-4">
              <div>
                <p className="text-sm font-medium text-foreground">
                  Auto-enrichment restrictions
                </p>
                <p className="text-xs text-muted-foreground">
                  Control exactly what the AI may save. It only uses details explicitly written by the customer in the chat.
                </p>
              </div>

              <div className="space-y-3">
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <p className="text-xs font-medium text-foreground">Extract Name</p>
                    <p className="text-[11px] text-muted-foreground">
                      Save when provided in chat; never infer from the WhatsApp username.
                    </p>
                  </div>
                  <Switch
                    checked={autoEnrichRules.extractName}
                    onCheckedChange={(checked) =>
                      setAutoEnrichRules((prev) => ({ ...prev, extractName: checked }))
                    }
                    disabled={disabled || !autoEnrichEnabled}
                  />
                </div>

                <div className="flex items-center justify-between gap-4">
                  <div>
                    <p className="text-xs font-medium text-foreground">Extract Email</p>
                    <p className="text-[11px] text-muted-foreground">
                      Save only when explicitly written by the customer.
                    </p>
                  </div>
                  <Switch
                    checked={autoEnrichRules.extractEmail}
                    onCheckedChange={(checked) =>
                      setAutoEnrichRules((prev) => ({ ...prev, extractEmail: checked }))
                    }
                    disabled={disabled || !autoEnrichEnabled}
                  />
                </div>

                <div className="flex items-center justify-between gap-4">
                  <div>
                    <p className="text-xs font-medium text-foreground">Extract Company</p>
                    <p className="text-[11px] text-muted-foreground">
                      Turn off for consumer stores (leaves company blank).
                    </p>
                  </div>
                  <Switch
                    checked={autoEnrichRules.extractCompany}
                    onCheckedChange={(checked) =>
                      setAutoEnrichRules((prev) => ({ ...prev, extractCompany: checked }))
                    }
                    disabled={disabled || !autoEnrichEnabled}
                  />
                </div>

                <div className="flex items-center justify-between gap-4">
                  <div>
                    <p className="text-xs font-medium text-foreground">Extract Intent Tags</p>
                    <p className="text-[11px] text-muted-foreground">
                      Add short interest tags from customer messages.
                    </p>
                  </div>
                  <Switch
                    checked={autoEnrichRules.extractIntentTags}
                    onCheckedChange={(checked) =>
                      setAutoEnrichRules((prev) => ({ ...prev, extractIntentTags: checked }))
                    }
                    disabled={disabled || !autoEnrichEnabled}
                  />
                </div>

                <div className="flex items-center justify-between gap-4">
                  <div>
                    <p className="text-xs font-medium text-foreground">Block sensitive attributes</p>
                    <p className="text-[11px] text-muted-foreground">
                      Never infer medical conditions, allergies, age, income, or other sensitive attributes.
                    </p>
                  </div>
                  <Switch
                    checked={autoEnrichRules.blockSensitiveAttributes}
                    onCheckedChange={(checked) =>
                      setAutoEnrichRules((prev) => ({ ...prev, blockSensitiveAttributes: checked }))
                    }
                    disabled={disabled || !autoEnrichEnabled}
                  />
                </div>
              </div>

              <div className="space-y-1.5 border-t border-border pt-3">
                <Label htmlFor="ai-enrich-tags" className="text-xs">
                  Allowed intent tags (comma-separated, optional)
                </Label>
                <Input
                  id="ai-enrich-tags"
                  value={allowedTagsInput}
                  onChange={(e) => setAllowedTagsInput(e.target.value)}
                  placeholder="face, eyes, lips, brushes, reorder, delivery, return, order support"
                  disabled={disabled || !autoEnrichEnabled || !autoEnrichRules.extractIntentTags}
                  className="text-xs"
                />
                <p className="text-[11px] text-muted-foreground">
                  When set, only these exact tags can be applied. Leave empty to allow free-form tags.
                </p>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="ai-enrich-custom" className="text-xs">
                  Additional restrictions (optional)
                </Label>
                <Textarea
                  id="ai-enrich-custom"
                  value={autoEnrichRules.customInstructions ?? ''}
                  onChange={(e) =>
                    setAutoEnrichRules((prev) => ({
                      ...prev,
                      customInstructions: e.target.value,
                    }))
                  }
                  placeholder="e.g. Ignore promotional phrases and nicknames. Only tag clear product or support intents."
                  rows={3}
                  disabled={disabled || !autoEnrichEnabled}
                  className="text-xs"
                />
              </div>
            </div>
          </CardContent>
        </Card>

        <AiKnowledgeCard
          accountId={accountId}
          canEdit={canEdit}
          hasEmbeddingsKey={
            embeddingsKeyEdited
              ? embeddingsKey.trim().length > 0
              : hasStoredEmbeddingsKey
          }
        />

        <div className="flex items-center justify-between">
          {configured ? (
            <Button
              variant="ghost"
              onClick={handleRemove}
              disabled={!canEdit || removing}
              className="text-destructive hover:text-destructive"
            >
              {removing ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Trash2 className="mr-2 h-4 w-4" />
              )}
              Remove
            </Button>
          ) : (
            <span />
          )}

          <Button onClick={handleSave} disabled={disabled}>
            {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Save
          </Button>
        </div>
      </div>
    </div>
  );
}
