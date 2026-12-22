'use client';

import { useEffect, useMemo, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import type { MessageTemplate } from '@/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  ArrowRight,
  Copy,
  ExternalLink,
  FileText,
  Globe,
  Image as ImageIcon,
  Loader2,
  Megaphone,
  Phone,
  Reply,
  Search,
  ShieldCheck,
  Video,
} from 'lucide-react';
import {
  formatLanguageLabel,
  isArabicLanguage,
} from '@/lib/broadcasts/composer';
import { extractVariableTokens } from '@/lib/whatsapp/template-validators';

const CATEGORY_STYLES: Record<string, string> = {
  Marketing: 'bg-purple-500/15 text-purple-400 border-purple-500/30',
  Utility: 'bg-blue-500/15 text-blue-400 border-blue-500/30',
  Authentication: 'bg-orange-500/15 text-orange-400 border-orange-500/30',
};

interface Step1Props {
  selectedTemplate: MessageTemplate | null;
  languageFilter: string;
  onLanguageFilterChange: (lang: string) => void;
  onSelect: (template: MessageTemplate) => void;
  onNext: () => void;
  onBack: () => void;
}

function renderHighlightedTemplateBody(bodyText: string) {
  const parts = bodyText.split(/(\{\{\s*[a-zA-Z0-9_]+\s*\}\})/g);
  return parts.map((part, idx) =>
    /^\{\{\s*[a-zA-Z0-9_]+\s*\}\}$/.test(part) ? (
      <span
        key={idx}
        className="mx-0.5 inline-block rounded bg-primary/20 px-1 py-0.5 font-mono text-[11px] font-medium text-primary"
      >
        {part}
      </span>
    ) : (
      <span key={idx}>{part}</span>
    ),
  );
}

export function Step1ChooseTemplate({
  selectedTemplate,
  languageFilter,
  onLanguageFilterChange,
  onSelect,
  onNext,
  onBack,
}: Step1Props) {
  const [templates, setTemplates] = useState<MessageTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');

  useEffect(() => {
    let cancelled = false;
    async function fetchTemplates() {
      try {
        const supabase = createClient();
        const { data, error: fetchError } = await supabase
          .from('message_templates')
          .select('*')
          .eq('status', 'APPROVED')
          .order('created_at', { ascending: false });

        if (fetchError) throw fetchError;
        if (!cancelled) setTemplates((data ?? []) as MessageTemplate[]);
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error ? err.message : 'Failed to load templates',
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    void fetchTemplates();
    return () => {
      cancelled = true;
    };
  }, []);

  const availableLanguages = useMemo(() => {
    const langs = new Set<string>();
    for (const t of templates) {
      langs.add(t.language || 'en_US');
    }
    return [...langs].sort();
  }, [templates]);

  const filteredTemplates = useMemo(() => {
    const q = search.trim().toLowerCase();
    return templates.filter((t) => {
      const lang = t.language || 'en_US';
      if (languageFilter !== 'all' && lang !== languageFilter) return false;
      if (q) {
        return (
          t.name.toLowerCase().includes(q) ||
          t.body_text.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [templates, languageFilter, search]);

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-primary" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex h-64 flex-col items-center justify-center gap-2">
        <p className="text-sm text-red-400">{error}</p>
      </div>
    );
  }

  const previewIsRtl = isArabicLanguage(selectedTemplate?.language);
  const selectedTokens = selectedTemplate
    ? extractVariableTokens(selectedTemplate.body_text)
    : [];

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-foreground">
          Step 1: Choose an Approved Template
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Pick the template language and select an approved Meta template to
          inspect its locked structure.
        </p>
      </div>

      {/* Language selector + search bar */}
      <div className="flex flex-col gap-3 rounded-xl border border-border bg-card/50 p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <Globe className="h-3.5 w-3.5 text-primary" />
            Language:
          </span>
          <button
            type="button"
            onClick={() => onLanguageFilterChange('all')}
            className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
              languageFilter === 'all'
                ? 'border-primary bg-primary/15 text-primary'
                : 'border-border bg-muted text-muted-foreground hover:text-foreground'
            }`}
          >
            All ({templates.length})
          </button>
          {availableLanguages.map((lang) => {
            const count = templates.filter(
              (t) => (t.language || 'en_US') === lang,
            ).length;
            const active = languageFilter === lang;
            return (
              <button
                key={lang}
                type="button"
                onClick={() => onLanguageFilterChange(lang)}
                className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                  active
                    ? 'border-primary bg-primary/15 text-primary'
                    : 'border-border bg-muted text-muted-foreground hover:text-foreground'
                }`}
              >
                {formatLanguageLabel(lang)} ({count})
              </button>
            );
          })}
        </div>

        <div className="relative w-full sm:w-64">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search approved templates..."
            className="h-9 border-border bg-muted pl-8 text-sm text-foreground"
          />
        </div>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
        {/* Approved-template selector */}
        <div>
          {filteredTemplates.length === 0 ? (
            <div className="flex h-48 flex-col items-center justify-center rounded-xl border border-border bg-card/50 p-6 text-center">
              <FileText className="mb-2 h-8 w-8 text-muted-foreground" />
              <p className="text-sm text-muted-foreground">
                No approved templates match this language or search.
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                Sync or submit templates under Settings → Templates first.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {filteredTemplates.map((template) => {
                const isSelected = selectedTemplate?.id === template.id;
                const catColor =
                  CATEGORY_STYLES[template.category] ?? CATEGORY_STYLES.Utility;
                const varCount = extractVariableTokens(template.body_text).length;
                const btnCount = template.buttons?.length ?? 0;

                return (
                  <button
                    key={template.id}
                    type="button"
                    onClick={() => onSelect(template)}
                    className={`flex flex-col gap-3 rounded-xl border p-4 text-left transition-all ${
                      isSelected
                        ? 'border-primary bg-primary/5 ring-1 ring-primary/30'
                        : 'border-border bg-card/50 hover:border-primary/40 hover:bg-card'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <h3 className="truncate text-sm font-semibold text-foreground">
                        {template.name}
                      </h3>
                      <span
                        className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${catColor}`}
                      >
                        {template.category === 'Marketing' && (
                          <Megaphone className="h-2.5 w-2.5" />
                        )}
                        {template.category}
                      </span>
                    </div>

                    <p
                      dir={isArabicLanguage(template.language) ? 'rtl' : 'ltr'}
                      className="line-clamp-3 text-xs text-muted-foreground"
                    >
                      {template.body_text}
                    </p>

                    <div className="mt-auto flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
                      <span className="rounded bg-muted px-1.5 py-0.5 font-medium text-foreground">
                        {formatLanguageLabel(template.language)}
                      </span>
                      {template.header_type && (
                        <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 uppercase">
                          {template.header_type === 'image' && (
                            <ImageIcon className="h-2.5 w-2.5 text-primary" />
                          )}
                          {template.header_type === 'video' && (
                            <Video className="h-2.5 w-2.5 text-primary" />
                          )}
                          {template.header_type}
                        </span>
                      )}
                      {varCount > 0 && (
                        <span className="rounded bg-muted px-1.5 py-0.5">
                          {varCount} var{varCount === 1 ? '' : 's'}
                        </span>
                      )}
                      {btnCount > 0 && (
                        <span className="rounded bg-muted px-1.5 py-0.5">
                          {btnCount} button{btnCount === 1 ? '' : 's'}
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Read-only preview of approved structure */}
        <div className="space-y-3">
          <div className="rounded-xl border border-border bg-card p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Approved Structure (Read-Only)
              </p>
              {selectedTemplate && (
                <span
                  className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                    CATEGORY_STYLES[selectedTemplate.category] ??
                    CATEGORY_STYLES.Utility
                  }`}
                >
                  {selectedTemplate.category === 'Marketing' && (
                    <Megaphone className="h-2.5 w-2.5" />
                  )}
                  {selectedTemplate.category}
                </span>
              )}
            </div>

            {!selectedTemplate ? (
              <div className="flex h-56 flex-col items-center justify-center rounded-lg border border-dashed border-border p-4 text-center">
                <FileText className="mb-2 h-6 w-6 text-muted-foreground" />
                <p className="text-xs text-muted-foreground">
                  Select a template to inspect its header, placeholders, footer,
                  and buttons.
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {/* Marketing Category Indicator Banner */}
                {selectedTemplate.category === 'Marketing' && (
                  <div className="flex items-start gap-2 rounded-lg border border-purple-500/30 bg-purple-500/10 p-2.5 text-[11px] text-purple-300">
                    <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>
                      <strong>Marketing template:</strong> Only contacts with
                      active marketing consent (and not opted-out or in service
                      recovery) will be eligible to receive this campaign.
                    </span>
                  </div>
                )}

                {/* WhatsApp Bubble Read-Only Structure */}
                <div className="rounded-xl bg-[#0b141a] p-3">
                  <div
                    dir={previewIsRtl ? 'rtl' : 'ltr'}
                    className="overflow-hidden rounded-lg bg-[#202c33] text-[#e9edef] shadow"
                  >
                    {selectedTemplate.header_type && (
                      <div className="border-b border-white/10 bg-black/20 px-3 py-2">
                        {selectedTemplate.header_type === 'text' ? (
                          <p className="text-xs font-semibold">
                            {selectedTemplate.header_content || 'Text header'}
                          </p>
                        ) : (
                          <div className="flex items-center gap-2 text-xs text-white/70">
                            {selectedTemplate.header_type === 'image' ? (
                              <ImageIcon className="h-4 w-4 text-primary" />
                            ) : selectedTemplate.header_type === 'video' ? (
                              <Video className="h-4 w-4 text-primary" />
                            ) : (
                              <FileText className="h-4 w-4 text-primary" />
                            )}
                            <span className="uppercase">
                              {selectedTemplate.header_type} Header Required
                            </span>
                          </div>
                        )}
                      </div>
                    )}

                    <div className="space-y-1.5 p-3">
                      <p className="whitespace-pre-wrap text-xs leading-relaxed">
                        {renderHighlightedTemplateBody(
                          selectedTemplate.body_text,
                        )}
                      </p>
                      {selectedTemplate.footer_text && (
                        <p className="pt-1 text-[10px] text-white/50">
                          {selectedTemplate.footer_text}
                        </p>
                      )}
                    </div>

                    {selectedTemplate.buttons &&
                      selectedTemplate.buttons.length > 0 && (
                        <div className="divide-y divide-white/10 border-t border-white/10">
                          {selectedTemplate.buttons.map((btn, i) => (
                            <div
                              key={i}
                              className="flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-[#53bdeb]"
                            >
                              {btn.type === 'QUICK_REPLY' && (
                                <Reply className="h-3.5 w-3.5" />
                              )}
                              {btn.type === 'URL' && (
                                <ExternalLink className="h-3.5 w-3.5" />
                              )}
                              {btn.type === 'PHONE_NUMBER' && (
                                <Phone className="h-3.5 w-3.5" />
                              )}
                              {btn.type === 'COPY_CODE' && (
                                <Copy className="h-3.5 w-3.5" />
                              )}
                              <span>{btn.text}</span>
                            </div>
                          ))}
                        </div>
                      )}
                  </div>
                </div>

                {/* Metadata summary */}
                <dl className="grid grid-cols-2 gap-2 rounded-lg bg-muted/50 p-2.5 text-[11px]">
                  <div>
                    <dt className="text-muted-foreground">Language</dt>
                    <dd className="font-medium text-foreground">
                      {formatLanguageLabel(selectedTemplate.language)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">Placeholders</dt>
                    <dd className="font-medium text-foreground">
                      {selectedTokens.length === 0
                        ? 'None (static)'
                        : selectedTokens
                            .map((t) => `{{${t.name ?? t.index}}}`)
                            .join(', ')}
                    </dd>
                  </div>
                </dl>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="flex items-center justify-between border-t border-border pt-4">
        <Button
          variant="outline"
          onClick={onBack}
          className="border-border text-muted-foreground"
        >
          Back
        </Button>
        <Button
          onClick={onNext}
          disabled={!selectedTemplate}
          className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          Next: Content
          <ArrowRight className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}
