'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import type { CustomField, MessageTemplate } from '@/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  ArrowLeft,
  ArrowRight,
  Calendar,
  Copy,
  ExternalLink,
  Image as ImageIcon,
  Loader2,
  Sparkles,
  Tag,
  Upload,
  User,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  extractVariableIndices,
  extractVariableTokens,
} from '@/lib/whatsapp/template-validators';
import {
  MEDIA_MAX_BYTES_BY_KIND,
  uploadAccountMedia,
} from '@/lib/storage/upload-media';
import {
  classifyTemplateVariable,
  getDefaultVariableMapping,
  getRequiredButtonFields,
  getTokenKey,
  insertDiscountCodeIntoOffer,
  isArabicLanguage,
  isMediaHeaderType,
  isValidHttpUrl,
  type BroadcastVariableMapping,
  type BroadcastVariableType,
} from '@/lib/broadcasts/composer';

const CONTACT_FIELDS = [
  { value: 'name', label: 'Customer Name' },
  { value: 'phone', label: 'Phone Number' },
  { value: 'email', label: 'Email Address' },
  { value: 'company', label: 'Company' },
];

const BROADCAST_MEDIA_BUCKET = 'chat-media';

interface Step2ContentProps {
  template: MessageTemplate;
  headerMediaUrl: string;
  onHeaderMediaUrlChange: (url: string) => void;
  headerText: string;
  onHeaderTextChange: (text: string) => void;
  variables: Record<string, BroadcastVariableMapping>;
  onVariablesChange: (vars: Record<string, BroadcastVariableMapping>) => void;
  discountCode: string;
  onDiscountCodeChange: (code: string) => void;
  buttonParams: Record<number, string>;
  onButtonParamsChange: (params: Record<number, string>) => void;
  onNext: () => void;
  onBack: () => void;
}

export function Step2Content({
  template,
  headerMediaUrl,
  onHeaderMediaUrlChange,
  headerText,
  onHeaderTextChange,
  variables,
  onVariablesChange,
  discountCode,
  onDiscountCodeChange,
  buttonParams,
  onButtonParamsChange,
  onNext,
  onBack,
}: Step2ContentProps) {
  const [customFields, setCustomFields] = useState<CustomField[]>([]);
  const [loadingFields, setLoadingFields] = useState(true);
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const isRtl = isArabicLanguage(template.language);
  const mediaHeaderType = isMediaHeaderType(template.header_type)
    ? template.header_type
    : null;
  const headerHasTextVar =
    template.header_type === 'text' &&
    extractVariableIndices(template.header_content ?? '').length > 0;

  const bodyTokens = useMemo(
    () => extractVariableTokens(template.body_text),
    [template.body_text],
  );
  const requiredButtonFields = useMemo(
    () => getRequiredButtonFields(template),
    [template],
  );

  // Load account custom fields for variable mapping dropdowns
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const supabase = createClient();
        const { data } = await supabase
          .from('custom_fields')
          .select('*')
          .order('field_name');
        if (!cancelled) setCustomFields((data ?? []) as CustomField[]);
      } finally {
        if (!cancelled) setLoadingFields(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Seed default variable mappings when template changes
  useEffect(() => {
    if (bodyTokens.length === 0) return;
    const next = { ...variables };
    let changed = false;
    for (const token of bodyTokens) {
      const key = getTokenKey(token);
      if (!next[key]) {
        next[key] = getDefaultVariableMapping(token, bodyTokens.length);
        changed = true;
      }
    }
    if (changed) onVariablesChange(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [template.id, bodyTokens]);

  // Seed template's approved header media URL when empty
  useEffect(() => {
    if (mediaHeaderType && !headerMediaUrl && template.header_media_url) {
      onHeaderMediaUrlChange(template.header_media_url);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [template.id, mediaHeaderType, template.header_media_url]);

  // Seed COPY_CODE button example if empty
  useEffect(() => {
    if (requiredButtonFields.length === 0) return;
    const next = { ...buttonParams };
    let changed = false;
    for (const field of requiredButtonFields) {
      if (field.type === 'COPY_CODE' && !next[field.index] && field.example) {
        next[field.index] = field.example;
        changed = true;
      }
    }
    if (changed) onButtonParamsChange(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [template.id, requiredButtonFields]);

  function updateVariable(key: string, patch: Partial<BroadcastVariableMapping>) {
    const current = variables[key] ?? {
      type: 'static' as BroadcastVariableType,
      value: '',
    };
    onVariablesChange({
      ...variables,
      [key]: { ...current, ...patch },
    });
  }

  async function handleFileUpload(file: File) {
    if (!mediaHeaderType) return;
    const maxBytes =
      mediaHeaderType === 'image'
        ? MEDIA_MAX_BYTES_BY_KIND.image
        : mediaHeaderType === 'video'
          ? MEDIA_MAX_BYTES_BY_KIND.video
          : MEDIA_MAX_BYTES_BY_KIND.document;

    if (file.size > maxBytes) {
      toast.error(
        `File is too large. Max size for ${mediaHeaderType} is ${Math.round(
          maxBytes / (1024 * 1024),
        )} MB.`,
      );
      return;
    }

    setUploading(true);
    try {
      const { publicUrl } = await uploadAccountMedia(
        BROADCAST_MEDIA_BUCKET,
        file,
      );
      onHeaderMediaUrlChange(publicUrl);
      toast.success('Header media uploaded');
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Failed to upload header media',
      );
    } finally {
      setUploading(false);
    }
  }

  // Validation for Next button
  const missingItems = useMemo(() => {
    const missing: string[] = [];
    if (mediaHeaderType) {
      if (!headerMediaUrl.trim()) {
        missing.push(`${mediaHeaderType} header`);
      } else if (!isValidHttpUrl(headerMediaUrl)) {
        missing.push(`valid ${mediaHeaderType} URL`);
      }
    }
    if (headerHasTextVar && !headerText.trim()) {
      missing.push('header text {{1}}');
    }
    for (const token of bodyTokens) {
      const key = getTokenKey(token);
      if (!variables[key]?.value?.trim()) {
        missing.push(`{{${key}}}`);
      }
    }
    for (const btn of requiredButtonFields) {
      if (!buttonParams[btn.index]?.trim()) {
        missing.push(`button "${btn.text}"`);
      }
    }
    return missing;
  }, [
    mediaHeaderType,
    headerMediaUrl,
    headerHasTextVar,
    headerText,
    bodyTokens,
    variables,
    requiredButtonFields,
    buttonParams,
  ]);

  const acceptAttr =
    mediaHeaderType === 'image'
      ? 'image/jpeg,image/png,image/webp'
      : mediaHeaderType === 'video'
        ? 'video/mp4,video/3gpp'
        : 'application/pdf,.doc,.docx';

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-foreground">
          Step 2: Content &amp; Dynamic Fields
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Fill in the required media, customer personalization, offer details,
          expiry date, and button parameters for{' '}
          <span className="font-medium text-foreground">{template.name}</span>.
        </p>
      </div>

      {/* 1. Image / Media Header Uploader (rendered only for media-header templates) */}
      {mediaHeaderType && (
        <div className="space-y-4 rounded-xl border border-border bg-card/50 p-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ImageIcon className="h-4 w-4 text-primary" />
              <h3 className="text-sm font-medium text-foreground">
                Header {mediaHeaderType === 'image' ? 'Image' : mediaHeaderType}
              </h3>
              <span className="rounded bg-primary/10 px-2 py-0.5 text-[10px] font-semibold uppercase text-primary">
                Required
              </span>
            </div>
            {headerMediaUrl && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => onHeaderMediaUrlChange('')}
                className="h-7 text-xs text-muted-foreground hover:text-foreground"
              >
                <X className="mr-1 h-3 w-3" />
                Clear
              </Button>
            )}
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-[minmax(0,1fr)_180px]">
            <div className="space-y-3">
              {/* Upload dropzone button */}
              <div
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  const file = e.dataTransfer.files?.[0];
                  if (file) void handleFileUpload(file);
                }}
                className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border bg-muted/40 p-4 text-center"
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept={acceptAttr}
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) void handleFileUpload(file);
                    e.target.value = '';
                  }}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={uploading}
                  onClick={() => fileInputRef.current?.click()}
                  className="border-border"
                >
                  {uploading ? (
                    <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                  ) : (
                    <Upload className="mr-1.5 h-4 w-4" />
                  )}
                  {uploading
                    ? 'Uploading…'
                    : `Upload ${mediaHeaderType === 'image' ? 'Image' : mediaHeaderType}`}
                </Button>
                <p className="text-[11px] text-muted-foreground">
                  Drag &amp; drop or choose a file (JPG, PNG, WebP — max 5 MB
                  for images)
                </p>
              </div>

              {/* Direct HTTPS URL input */}
              <div>
                <label className="mb-1 block text-xs font-medium text-muted-foreground">
                  Or paste a public HTTPS URL
                </label>
                <Input
                  type="url"
                  value={headerMediaUrl}
                  onChange={(e) => onHeaderMediaUrlChange(e.target.value)}
                  placeholder="https://example.com/campaign-banner.jpg"
                  className="border-border bg-muted text-foreground"
                />
              </div>
            </div>

            {/* Thumbnail Preview */}
            {mediaHeaderType === 'image' && (
              <div className="flex items-center justify-center overflow-hidden rounded-lg border border-border bg-muted/30 p-2">
                {headerMediaUrl.trim() && isValidHttpUrl(headerMediaUrl) ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={headerMediaUrl.trim()}
                    alt="Broadcast header"
                    className="max-h-36 w-full rounded object-cover"
                  />
                ) : (
                  <div className="flex flex-col items-center gap-1 text-center text-xs text-muted-foreground">
                    <ImageIcon className="h-6 w-6 opacity-50" />
                    <span>No image yet</span>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Text Header Variable (only if text header has {{1}}) */}
      {headerHasTextVar && (
        <div className="rounded-xl border border-border bg-card/50 p-4">
          <label className="mb-1.5 block text-sm font-medium text-foreground">
            Header Text Variable <span className="font-mono text-primary">{'{{1}}'}</span>
          </label>
          <Input
            dir={isRtl ? 'rtl' : 'ltr'}
            value={headerText}
            onChange={(e) => onHeaderTextChange(e.target.value)}
            placeholder="Header highlight text"
            className="border-border bg-muted text-foreground"
          />
        </div>
      )}

      {/* 2. Dynamic Body Variable Fields */}
      {bodyTokens.length === 0 ? (
        <div className="rounded-xl border border-border bg-card/50 p-5 text-center text-sm text-muted-foreground">
          This template body has no dynamic variables.
        </div>
      ) : (
        <div className="space-y-4">
          {bodyTokens.map((token, idx) => {
            const key = getTokenKey(token);
            const slotKind = classifyTemplateVariable(token, bodyTokens.length);
            const mapping = variables[key] ?? {
              type: 'static' as BroadcastVariableType,
              value: '',
            };

            const slotTitle =
              slotKind === 'customer_name'
                ? 'Customer Name'
                : slotKind === 'offer_details'
                  ? 'Offer Details'
                  : slotKind === 'expiry_date'
                    ? 'Expiry Date'
                    : `Variable ${idx + 1}`;

            return (
              <div
                key={key}
                className="space-y-3 rounded-xl border border-border bg-card/50 p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    {slotKind === 'customer_name' && (
                      <User className="h-4 w-4 text-primary" />
                    )}
                    {slotKind === 'offer_details' && (
                      <Sparkles className="h-4 w-4 text-primary" />
                    )}
                    {slotKind === 'expiry_date' && (
                      <Calendar className="h-4 w-4 text-primary" />
                    )}
                    <span className="text-sm font-medium text-foreground">
                      {slotTitle}
                    </span>
                    <span className="rounded bg-primary/10 px-2 py-0.5 font-mono text-xs text-primary">
                      {`{{${key}}}`}
                    </span>
                    <span className="text-[11px] text-muted-foreground">
                      Position #{idx + 1}
                    </span>
                  </div>

                  {/* Mapping Mode Switcher */}
                  <div className="w-40">
                    <Select
                      value={mapping.type}
                      onValueChange={(val) =>
                        updateVariable(key, {
                          type: val as BroadcastVariableType,
                          value:
                            val === 'field'
                              ? 'name'
                              : val === 'static'
                                ? ''
                                : '',
                        })
                      }
                    >
                      <SelectTrigger className="h-8 border-border bg-muted text-xs text-foreground">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="border-border bg-popover">
                        <SelectItem value="field">Contact Field</SelectItem>
                        <SelectItem value="static">Static Text</SelectItem>
                        <SelectItem value="custom_field">
                          Custom Field
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                {/* Slot-specific input UI */}
                {mapping.type === 'field' ? (
                  <Select
                    value={mapping.value || undefined}
                    onValueChange={(val) =>
                      updateVariable(key, { value: val || '' })
                    }
                  >
                    <SelectTrigger className="w-full border-border bg-muted text-foreground">
                      <SelectValue placeholder="Choose contact field..." />
                    </SelectTrigger>
                    <SelectContent className="border-border bg-popover">
                      {CONTACT_FIELDS.map((f) => (
                        <SelectItem key={f.value} value={f.value}>
                          {f.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : mapping.type === 'custom_field' ? (
                  <Select
                    value={mapping.value || undefined}
                    onValueChange={(val) =>
                      updateVariable(key, { value: val || '' })
                    }
                  >
                    <SelectTrigger className="w-full border-border bg-muted text-foreground">
                      <SelectValue
                        placeholder={
                          loadingFields
                            ? 'Loading custom fields...'
                            : customFields.length === 0
                              ? 'No custom fields configured'
                              : 'Select custom field...'
                        }
                      />
                    </SelectTrigger>
                    <SelectContent className="border-border bg-popover">
                      {customFields.map((f) => (
                        <SelectItem key={f.id} value={f.id}>
                          {f.field_name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : slotKind === 'offer_details' ? (
                  <div className="space-y-3">
                    <Textarea
                      dir={isRtl ? 'rtl' : 'ltr'}
                      rows={2}
                      value={mapping.value}
                      onChange={(e) =>
                        updateVariable(key, { value: e.target.value })
                      }
                      placeholder={
                        isRtl
                          ? 'مثال: خصم 20% على جميع منتجات المكياج'
                          : 'e.g. Enjoy 20% off all mineral skincare sets'
                      }
                      className="border-border bg-muted text-foreground"
                    />
                    {/* Discount-code helper inserted into offer details */}
                    <div className="flex flex-col gap-2 rounded-lg border border-border/70 bg-muted/40 p-3 sm:flex-row sm:items-center">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                        <Tag className="h-3.5 w-3.5 text-primary" />
                        <span>Discount code helper:</span>
                      </div>
                      <Input
                        value={discountCode}
                        onChange={(e) => onDiscountCodeChange(e.target.value)}
                        placeholder="e.g. GLOW20"
                        className="h-8 flex-1 border-border bg-background font-mono text-xs uppercase text-foreground"
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={!discountCode.trim()}
                        onClick={() => {
                          const updated = insertDiscountCodeIntoOffer(
                            mapping.value,
                            discountCode,
                            template.language,
                          );
                          updateVariable(key, { value: updated });
                          toast.success('Discount code inserted into offer details');
                        }}
                        className="h-8 border-primary/40 text-xs text-primary hover:bg-primary/10"
                      >
                        Insert into Offer Details
                      </Button>
                    </div>
                  </div>
                ) : slotKind === 'expiry_date' ? (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-[200px_minmax(0,1fr)]">
                    <Input
                      type="date"
                      aria-label="Pick expiry date"
                      onChange={(e) => {
                        const raw = e.target.value;
                        if (!raw) return;
                        const dt = new Date(`${raw}T00:00:00`);
                        const formatted = Number.isNaN(dt.getTime())
                          ? raw
                          : dt.toLocaleDateString(
                              isRtl ? 'ar-KW' : 'en-US',
                              {
                                year: 'numeric',
                                month: 'short',
                                day: 'numeric',
                              },
                            );
                        updateVariable(key, { value: formatted });
                      }}
                      className="border-border bg-muted text-foreground"
                    />
                    <Input
                      dir={isRtl ? 'rtl' : 'ltr'}
                      value={mapping.value}
                      onChange={(e) =>
                        updateVariable(key, { value: e.target.value })
                      }
                      placeholder={
                        isRtl ? 'مثال: 31 ديسمبر 2026' : 'e.g. Dec 31, 2026'
                      }
                      className="border-border bg-muted text-foreground"
                    />
                  </div>
                ) : (
                  <Input
                    dir={isRtl ? 'rtl' : 'ltr'}
                    value={mapping.value}
                    onChange={(e) =>
                      updateVariable(key, { value: e.target.value })
                    }
                    placeholder="Enter value..."
                    className="border-border bg-muted text-foreground"
                  />
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* 3. Dynamic Button Fields (ONLY rendered when required by the selected template) */}
      {requiredButtonFields.length > 0 && (
        <div className="space-y-3 rounded-xl border border-border bg-card/50 p-4">
          <div className="flex items-center gap-2">
            <ExternalLink className="h-4 w-4 text-primary" />
            <h3 className="text-sm font-medium text-foreground">
              Required Button Parameters
            </h3>
          </div>
          <p className="text-xs text-muted-foreground">
            Only buttons that require a runtime parameter are shown below.
          </p>

          <div className="space-y-3">
            {requiredButtonFields.map((btn) => (
              <div key={btn.index} className="space-y-1.5">
                <label className="flex items-center gap-2 text-xs font-medium text-foreground">
                  {btn.type === 'COPY_CODE' ? (
                    <Copy className="h-3.5 w-3.5 text-primary" />
                  ) : (
                    <ExternalLink className="h-3.5 w-3.5 text-primary" />
                  )}
                  <span>{btn.label}</span>
                  {btn.url && (
                    <span className="font-mono text-[11px] text-muted-foreground">
                      ({btn.url})
                    </span>
                  )}
                </label>
                <Input
                  value={buttonParams[btn.index] ?? ''}
                  onChange={(e) =>
                    onButtonParamsChange({
                      ...buttonParams,
                      [btn.index]: e.target.value,
                    })
                  }
                  placeholder={btn.placeholder}
                  className="border-border bg-muted text-foreground"
                />
              </div>
            ))}
          </div>
        </div>
      )}

      {missingItems.length > 0 && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-300">
          Complete all required fields before continuing — missing:{' '}
          <span className="font-semibold">{missingItems.join(', ')}</span>.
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
          disabled={missingItems.length > 0}
          className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          Next: Audience &amp; Routing
          <ArrowRight className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}
