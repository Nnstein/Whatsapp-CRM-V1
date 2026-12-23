"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import type { Contact, MessageTemplate, WhatsAppConfig } from "@/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import {
  AlertCircle,
  ArrowLeft,
  ChevronRight,
  Copy,
  CornerDownLeft,
  ExternalLink,
  FileText,
  Image as ImageIcon,
  LayoutTemplate,
  Loader2,
  Phone,
  Search,
  Upload,
  Video,
  X,
} from "lucide-react";
import {
  extractVariableIndices,
  extractVariableTokens,
  renderTemplateBody,
  type TemplateVariableToken,
} from "@/lib/whatsapp/template-validators";
import {
  deleteAccountMedia,
  MEDIA_MAX_BYTES_BY_KIND,
  uploadAccountMedia,
} from "@/lib/storage/upload-media";
import {
  isArabicLanguage,
  isValidHttpUrl,
} from "@/lib/broadcasts/composer";
import { toast } from "sonner";

type MediaHeaderKind = "image" | "video" | "document";

const CHAT_MEDIA_BUCKET = "chat-media";

const MEDIA_PICKER_ACCEPT: Record<MediaHeaderKind, string> = {
  image: "image/png,image/jpeg,image/webp",
  video: "video/mp4,video/3gpp",
  document:
    "application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-powerpoint,application/vnd.openxmlformats-officedocument.presentationml.presentation,text/plain",
};

const MEDIA_LABELS: Record<MediaHeaderKind, string> = {
  image: "Image",
  video: "Video",
  document: "Document",
};

export interface TemplateSendValues {
  body: string[];
  headerText?: string;
  headerMediaUrl?: string;
  headerFilename?: string;
  buttonParams?: Record<number, string>;
  /** The whatsapp_config row the user selected (only set when multi-number). */
  configId?: string;
}

interface TemplatePickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (template: MessageTemplate, values: TemplateSendValues) => void;
  /** Contact context used to auto-fill variable placeholders (e.g. name, company). */
  contact?: Contact | null;
  /**
   * When provided and has 2+ entries, the picker shows a number-selection
   * step before the template list so the sender can choose which WhatsApp
   * number to initiate the conversation from.
   * Pass only the numbers the current user is allowed to use.
   */
  whatsappNumbers?: WhatsAppConfig[];
  /** Pre-selected config id — skips the number-picker step. */
  preselectedConfigId?: string;
}

interface UrlButtonSlot {
  index: number;
  text: string;
  url: string;
}

interface CopyCodeSlot {
  index: number;
  text: string;
  example: string;
}

function isMediaHeaderKind(
  headerType?: string | null,
): headerType is MediaHeaderKind {
  return (
    headerType === "image" ||
    headerType === "video" ||
    headerType === "document"
  );
}

function collectVariableSlots(template: MessageTemplate): {
  headerMediaType: MediaHeaderKind | null;
  headerTextTokens: TemplateVariableToken[];
  bodyTokens: TemplateVariableToken[];
  bodyVars: number[];
  urlButtonSlots: UrlButtonSlot[];
  copyCodeSlots: CopyCodeSlot[];
} {
  const headerMediaType = isMediaHeaderKind(template.header_type)
    ? template.header_type
    : null;
  const headerTextTokens =
    template.header_type === "text" && template.header_content
      ? extractVariableTokens(template.header_content)
      : [];
  const bodyTokens = extractVariableTokens(template.body_text);
  const bodyVars = bodyTokens.map((t) => t.index);
  const urlButtonSlots: UrlButtonSlot[] = [];
  const copyCodeSlots: CopyCodeSlot[] = [];
  (template.buttons ?? []).forEach((b, i) => {
    if (b.type === "URL" && extractVariableIndices(b.url).length > 0) {
      urlButtonSlots.push({ index: i, text: b.text, url: b.url });
    } else if (b.type === "COPY_CODE") {
      copyCodeSlots.push({ index: i, text: b.text, example: b.example ?? "" });
    }
  });
  return {
    headerMediaType,
    headerTextTokens,
    bodyTokens,
    bodyVars,
    urlButtonSlots,
    copyCodeSlots,
  };
}

function resolveDefaultParamValue(
  token: TemplateVariableToken,
  contact?: Contact | null,
): string {
  if (!contact) return "";
  const rawName = token.name ?? String(token.index);
  const lower = rawName.toLowerCase();

  if (
    lower.includes("name") ||
    lower.includes("customer") ||
    lower.includes("client") ||
    lower.includes("user") ||
    token.index === 1
  ) {
    return contact.name ?? "";
  }

  if (
    lower.includes("company") ||
    lower.includes("business") ||
    lower.includes("org")
  ) {
    return contact.company ?? "";
  }

  if (lower.includes("email")) {
    return contact.email ?? "";
  }

  if (lower.includes("phone") || lower.includes("mobile")) {
    return contact.phone ?? "";
  }

  return "";
}

function getBasenameFromUrl(url: string): string {
  try {
    const pathname = new URL(url).pathname;
    const base = pathname.split("/").pop();
    return base ? decodeURIComponent(base) : "Document";
  } catch {
    return "Document";
  }
}

function HeaderFormatBadge({ headerType }: { headerType?: string | null }) {
  if (!headerType) return null;
  if (headerType === "image") {
    return (
      <Badge variant="outline" className="gap-1 border-border text-[10px] text-muted-foreground">
        <ImageIcon className="h-2.5 w-2.5" />
        Image
      </Badge>
    );
  }
  if (headerType === "video") {
    return (
      <Badge variant="outline" className="gap-1 border-border text-[10px] text-muted-foreground">
        <Video className="h-2.5 w-2.5" />
        Video
      </Badge>
    );
  }
  if (headerType === "document") {
    return (
      <Badge variant="outline" className="gap-1 border-border text-[10px] text-muted-foreground">
        <FileText className="h-2.5 w-2.5" />
        Document
      </Badge>
    );
  }
  return (
    <Badge variant="outline" className="border-border text-[10px] text-muted-foreground">
      Text header
    </Badge>
  );
}

export function TemplatePicker({
  open,
  onOpenChange,
  onSelect,
  contact,
  whatsappNumbers,
  preselectedConfigId,
}: TemplatePickerProps) {
  const [templates, setTemplates] = useState<MessageTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [selected, setSelected] = useState<MessageTemplate | null>(null);
  const [params, setParams] = useState<string[]>([]);
  const [headerText, setHeaderText] = useState<string>("");
  const [headerMediaUrl, setHeaderMediaUrl] = useState<string>("");
  const [headerFilename, setHeaderFilename] = useState<string>("");
  const [buttonParams, setButtonParams] = useState<Record<number, string>>({});
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Track a file uploaded in this session so closing/backing out GCs it.
  // Cleared without deleting when the user clicks "Send template".
  const stagedUploadPathRef = useRef<string | null>(null);

  // Number selection step (only used when whatsappNumbers has 2+ entries)
  const [selectedConfigId, setSelectedConfigId] = useState<string | null>(
    preselectedConfigId ?? null,
  );

  const needsNumberPick =
    (whatsappNumbers?.length ?? 0) > 1 && selectedConfigId === null;

  useEffect(() => {
    if (!open) return;

    let cancelled = false;
    (async () => {
      setLoading(true);
      const supabase = createClient();
      const {
        data: { user },
      } = await supabase.auth.getUser();

      if (!user) {
        if (!cancelled) {
          setTemplates([]);
          setLoading(false);
        }
        return;
      }

      const { data, error } = await supabase
        .from("message_templates")
        .select("*")
        .eq("status", "APPROVED")
        .order("created_at", { ascending: false });

      if (cancelled) return;
      if (error) {
        console.error("Failed to fetch templates:", error);
        setTemplates([]);
      } else {
        setTemplates((data as MessageTemplate[]) ?? []);
      }
      setLoading(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [open]);

  function gcStagedUpload() {
    const path = stagedUploadPathRef.current;
    if (path) {
      stagedUploadPathRef.current = null;
      void deleteAccountMedia(CHAT_MEDIA_BUCKET, path).catch(() => {});
    }
  }

  // Cleanup on unmount if dialog unmounts with an unsent uploaded file.
  useEffect(() => {
    return () => {
      gcStagedUpload();
    };
  }, []);

  function resetSelection(keepUploaded = false) {
    if (!keepUploaded) gcStagedUpload();
    setSelected(null);
    setParams([]);
    setHeaderText("");
    setHeaderMediaUrl("");
    setHeaderFilename("");
    setButtonParams({});
    setUploading(false);
  }

  function handleOpenChange(next: boolean, keepUploaded = false) {
    if (!next) {
      resetSelection(keepUploaded);
      setSearchQuery("");
      setSelectedConfigId(preselectedConfigId ?? null);
    }
    onOpenChange(next);
  }

  function pickTemplate(template: MessageTemplate) {
    const slots = collectVariableSlots(template);
    const initialParams = slots.bodyTokens.map((t) =>
      resolveDefaultParamValue(t, contact),
    );
    const initialHeader =
      slots.headerTextTokens.length > 0
        ? resolveDefaultParamValue(slots.headerTextTokens[0], contact)
        : "";
    const storedMediaUrl = template.header_media_url?.trim();
    const rawHeaderSample: unknown = template.sample_values?.header;
    const headerSampleCandidate =
      typeof rawHeaderSample === "string"
        ? rawHeaderSample
        : Array.isArray(rawHeaderSample) && typeof rawHeaderSample[0] === "string"
          ? rawHeaderSample[0]
          : undefined;
    const sampleHeader =
      headerSampleCandidate && isValidHttpUrl(headerSampleCandidate.trim())
        ? headerSampleCandidate.trim()
        : "";
    const initialMediaUrl = storedMediaUrl || sampleHeader || "";
    const initialButtonParams: Record<number, string> = {};
    for (const slot of slots.copyCodeSlots) {
      initialButtonParams[slot.index] = slot.example;
    }

    // Always open the preview & configure step so every template — including
    // 0-variable media templates and static templates with buttons — is
    // previewed and validated before sending.
    setSelected(template);
    setParams(initialParams);
    setHeaderText(initialHeader);
    setHeaderMediaUrl(initialMediaUrl);
    setHeaderFilename("");
    setButtonParams(initialButtonParams);
  }

  async function handleFileUpload(file: File) {
    if (!selected || !slots?.headerMediaType) return;
    const kind = slots.headerMediaType;
    const maxBytes = MEDIA_MAX_BYTES_BY_KIND[kind];
    if (file.size > maxBytes) {
      const mb = Math.round(maxBytes / (1024 * 1024));
      toast.error(`${MEDIA_LABELS[kind]} must be ${mb} MB or smaller.`);
      return;
    }

    setUploading(true);
    try {
      const prevPath = stagedUploadPathRef.current;
      const result = await uploadAccountMedia(CHAT_MEDIA_BUCKET, file);
      if (prevPath) {
        void deleteAccountMedia(CHAT_MEDIA_BUCKET, prevPath).catch(() => {});
      }
      stagedUploadPathRef.current = result.path;
      setHeaderMediaUrl(result.publicUrl);
      if (kind === "document") {
        setHeaderFilename(file.name);
      }
      toast.success(`${MEDIA_LABELS[kind]} uploaded`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Upload failed";
      toast.error(`Failed to upload ${MEDIA_LABELS[kind].toLowerCase()}: ${msg}`);
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  function handleClearMedia() {
    gcStagedUpload();
    setHeaderMediaUrl("");
    setHeaderFilename("");
  }

  function confirm() {
    if (!selected || !slots) return;
    const values: TemplateSendValues = { body: params };
    if (headerText.trim()) values.headerText = headerText.trim();
    if (slots.headerMediaType && headerMediaUrl.trim()) {
      values.headerMediaUrl = headerMediaUrl.trim();
    }
    if (slots.headerMediaType === "document" && headerFilename.trim()) {
      values.headerFilename = headerFilename.trim();
    }
    if (Object.keys(buttonParams).length > 0) {
      values.buttonParams = Object.fromEntries(
        Object.entries(buttonParams).map(([k, v]) => [Number(k), v.trim()]),
      );
    }
    if (selectedConfigId) values.configId = selectedConfigId;

    // Hand ownership of the uploaded file to the outgoing message so it is
    // not garbage-collected when the dialog closes.
    stagedUploadPathRef.current = null;
    onSelect(selected, values);
    handleOpenChange(false, true);
  }

  const filteredTemplates = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return templates;
    return templates.filter((t) => {
      return (
        t.name.toLowerCase().includes(q) ||
        t.body_text.toLowerCase().includes(q) ||
        t.category.toLowerCase().includes(q) ||
        (t.header_type ?? "").toLowerCase().includes(q)
      );
    });
  }, [templates, searchQuery]);

  const slots = useMemo(
    () => (selected ? collectVariableSlots(selected) : null),
    [selected],
  );

  const hasValidMedia =
    !slots?.headerMediaType || isValidHttpUrl(headerMediaUrl.trim());

  const canConfirm =
    !!selected &&
    !!slots &&
    !uploading &&
    hasValidMedia &&
    slots.bodyVars.every((_, i) => (params[i] ?? "").trim().length > 0) &&
    (slots.headerTextTokens.length === 0 || headerText.trim().length > 0) &&
    slots.urlButtonSlots.every(
      (s) => (buttonParams[s.index] ?? "").trim().length > 0,
    ) &&
    slots.copyCodeSlots.every(
      (s) => (buttonParams[s.index] ?? "").trim().length > 0,
    );

  const selectedNumber = whatsappNumbers?.find((n) => n.id === selectedConfigId);
  const previewIsRtl = selected ? isArabicLanguage(selected.language) : false;

  return (
    <Dialog open={open} onOpenChange={(next) => handleOpenChange(next)}>
      <DialogContent className="border-border bg-popover sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-popover-foreground">
            <LayoutTemplate className="h-4 w-4 text-primary" />
            {needsNumberPick
              ? "Choose a WhatsApp number"
              : selected
              ? selected.name
              : "Send template"}
          </DialogTitle>
          <DialogDescription className="text-muted-foreground">
            {needsNumberPick
              ? "Select which phone number to initiate this conversation from."
              : selected
              ? "Preview this template and fill in any required media or variables before sending."
              : "Pick an approved WhatsApp template to send to this contact."}
          </DialogDescription>
        </DialogHeader>

        {needsNumberPick ? (
          <div className="space-y-2">
            {whatsappNumbers!.map((num) => (
              <button
                key={num.id}
                type="button"
                onClick={() => setSelectedConfigId(num.id)}
                className="w-full rounded-md border border-border bg-background/50 p-3 text-left transition-colors hover:border-primary/40 hover:bg-popover flex items-center gap-3"
              >
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/10">
                  <Phone className="h-4 w-4 text-primary" />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-popover-foreground">
                    {num.label}
                  </p>
                  <p className="text-[11px] text-muted-foreground font-mono">
                    ID: {num.phone_number_id}
                  </p>
                </div>
                {num.is_default && (
                  <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                    Default
                  </span>
                )}
                <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
              </button>
            ))}
          </div>
        ) : !selected ? (
          <div className="space-y-2">
            {!loading && templates.length > 0 && (
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search templates by name, text, category, or media…"
                  className="h-8 border-border bg-muted pl-8 text-xs text-foreground placeholder:text-muted-foreground"
                />
              </div>
            )}
            <div className="max-h-[55vh] space-y-2 overflow-y-auto">
              {loading ? (
                <div className="flex items-center justify-center py-8">
                  <Loader2 className="h-5 w-5 animate-spin text-primary" />
                </div>
              ) : filteredTemplates.length === 0 ? (
                <div className="rounded-md border border-border bg-background/50 p-6 text-center">
                  <p className="text-sm text-popover-foreground">
                    {templates.length === 0 ? "No approved templates" : "No matching templates"}
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {templates.length === 0
                      ? "Approve a template in Meta WhatsApp Manager, then sync it from Settings → Templates."
                      : "Try a different search term."}
                  </p>
                </div>
              ) : (
                filteredTemplates.map((t) => {
                  const buttonCount = t.buttons?.length ?? 0;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => pickTemplate(t)}
                      className="w-full rounded-md border border-border bg-background/50 p-3 text-left transition-colors hover:border-primary/40 hover:bg-popover"
                    >
                      <div className="flex items-start gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <p className="truncate text-sm font-medium text-popover-foreground">
                              {t.name}
                            </p>
                            <Badge className="border border-primary/30 bg-primary/20 text-[10px] text-primary">
                              {t.category}
                            </Badge>
                            <HeaderFormatBadge headerType={t.header_type} />
                            {buttonCount > 0 && (
                              <Badge variant="outline" className="border-border text-[10px] text-muted-foreground">
                                {buttonCount} {buttonCount === 1 ? "button" : "buttons"}
                              </Badge>
                            )}
                            {t.language && (
                              <span className="text-[10px] uppercase text-muted-foreground">
                                {t.language}
                              </span>
                            )}
                          </div>
                          <p
                            dir={isArabicLanguage(t.language) ? "rtl" : "ltr"}
                            className="mt-1 line-clamp-2 text-xs text-muted-foreground"
                          >
                            {t.body_text}
                          </p>
                        </div>
                        <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        ) : (
          <div className="max-h-[65vh] space-y-3 overflow-y-auto pr-1">
            {/* WhatsApp-style Preview Card */}
            <div
              dir={previewIsRtl ? "rtl" : "ltr"}
              className="overflow-hidden rounded-lg border border-border bg-background/60"
            >
              <div className="space-y-2 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                    Preview
                  </span>
                  <div className="flex items-center gap-1.5">
                    <HeaderFormatBadge headerType={selected.header_type} />
                    {selected.language && (
                      <span className="text-[10px] uppercase text-muted-foreground">
                        {selected.language}
                      </span>
                    )}
                  </div>
                </div>

                {/* Media header preview */}
                {slots?.headerMediaType === "image" && (
                  isValidHttpUrl(headerMediaUrl.trim()) ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={headerMediaUrl.trim()}
                      alt="Template header"
                      className="max-h-44 w-full rounded-md object-cover"
                    />
                  ) : (
                    <div className="flex items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
                      <AlertCircle className="h-4 w-4 shrink-0" />
                      <span>Image required — upload an image or paste an HTTPS URL below.</span>
                    </div>
                  )
                )}
                {slots?.headerMediaType === "video" && (
                  isValidHttpUrl(headerMediaUrl.trim()) ? (
                    <video
                      src={headerMediaUrl.trim()}
                      controls
                      className="max-h-44 w-full rounded-md bg-black"
                    />
                  ) : (
                    <div className="flex items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
                      <AlertCircle className="h-4 w-4 shrink-0" />
                      <span>Video required — upload a video or paste an HTTPS URL below.</span>
                    </div>
                  )
                )}
                {slots?.headerMediaType === "document" && (
                  isValidHttpUrl(headerMediaUrl.trim()) ? (
                    <div className="flex items-center gap-2 rounded-md border border-border bg-muted/60 px-3 py-2 text-xs text-popover-foreground">
                      <FileText className="h-4 w-4 shrink-0 text-primary" />
                      <span className="truncate font-medium">
                        {headerFilename.trim() || getBasenameFromUrl(headerMediaUrl.trim())}
                      </span>
                    </div>
                  ) : (
                    <div className="flex items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
                      <AlertCircle className="h-4 w-4 shrink-0" />
                      <span>Document required — upload a file or paste an HTTPS URL below.</span>
                    </div>
                  )
                )}

                {/* Text header preview */}
                {selected.header_type === "text" && selected.header_content && (
                  <p className="text-sm font-semibold text-popover-foreground">
                    {renderTemplateBody(
                      selected.header_content,
                      headerText ? [headerText] : [],
                    )}
                  </p>
                )}

                {/* Body preview */}
                <p className="whitespace-pre-wrap text-sm text-popover-foreground">
                  {renderTemplateBody(selected.body_text, params)}
                </p>

                {/* Footer preview */}
                {selected.footer_text && (
                  <p className="text-xs italic text-muted-foreground">
                    {selected.footer_text}
                  </p>
                )}
              </div>

              {/* Buttons preview */}
              {selected.buttons && selected.buttons.length > 0 && (
                <div className="divide-y divide-border border-t border-border bg-muted/30">
                  {selected.buttons.map((btn, idx) => (
                    <div
                      key={`${btn.type}-${idx}`}
                      className="flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-primary"
                    >
                      {btn.type === "QUICK_REPLY" && <CornerDownLeft className="h-3.5 w-3.5" />}
                      {btn.type === "URL" && <ExternalLink className="h-3.5 w-3.5" />}
                      {btn.type === "PHONE_NUMBER" && <Phone className="h-3.5 w-3.5" />}
                      {btn.type === "COPY_CODE" && <Copy className="h-3.5 w-3.5" />}
                      <span>{btn.text}</span>
                      {btn.type === "COPY_CODE" && (buttonParams[idx] || btn.example) && (
                        <span className="rounded bg-primary/10 px-1.5 py-0.5 font-mono text-[10px]">
                          {buttonParams[idx] || btn.example}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Media header inputs */}
            {slots?.headerMediaType && (
              <div className="space-y-2 rounded-md border border-border bg-muted/20 p-3">
                <div className="flex items-center justify-between gap-2">
                  <Label className="text-xs font-medium text-popover-foreground">
                    {MEDIA_LABELS[slots.headerMediaType]} header (required)
                  </Label>
                  <div className="flex items-center gap-1.5">
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept={MEDIA_PICKER_ACCEPT[slots.headerMediaType]}
                      className="hidden"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) void handleFileUpload(file);
                      }}
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={uploading}
                      onClick={() => fileInputRef.current?.click()}
                      className="h-7 gap-1 text-xs"
                    >
                      {uploading ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Upload className="h-3 w-3" />
                      )}
                      {uploading ? "Uploading…" : `Upload ${MEDIA_LABELS[slots.headerMediaType]}`}
                    </Button>
                    {headerMediaUrl && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={handleClearMedia}
                        className="h-7 w-7 p-0 text-muted-foreground hover:text-foreground"
                        title="Clear media"
                      >
                        <X className="h-3.5 w-3.5" />
                      </Button>
                    )}
                  </div>
                </div>
                <Input
                  value={headerMediaUrl}
                  onChange={(e) => {
                    // Switching to a manual URL detaches any prior staged upload.
                    if (stagedUploadPathRef.current) gcStagedUpload();
                    setHeaderMediaUrl(e.target.value);
                  }}
                  placeholder={`https://example.com/${slots.headerMediaType === "image" ? "promo.jpg" : slots.headerMediaType === "video" ? "promo.mp4" : "catalog.pdf"}`}
                  className="border-border bg-muted text-xs text-foreground placeholder:text-muted-foreground"
                />
                {headerMediaUrl.trim() && !isValidHttpUrl(headerMediaUrl.trim()) && (
                  <p className="text-[11px] text-destructive">
                    Enter a valid public HTTP/HTTPS URL.
                  </p>
                )}
                {slots.headerMediaType === "document" && (
                  <div className="space-y-1 pt-1">
                    <Label className="text-[11px] text-muted-foreground">
                      Document filename (optional)
                    </Label>
                    <Input
                      value={headerFilename}
                      onChange={(e) => setHeaderFilename(e.target.value)}
                      placeholder="e.g. BellaPierre-Catalog.pdf"
                      className="h-8 border-border bg-muted text-xs text-foreground placeholder:text-muted-foreground"
                    />
                  </div>
                )}
              </div>
            )}

            {/* Text header variable input */}
            {slots && slots.headerTextTokens.length > 0 && (
              <div className="space-y-1">
                <Label className="text-xs text-popover-foreground">
                  {`Header {{${slots.headerTextTokens[0].name ?? slots.headerTextTokens[0].index}}}`}
                </Label>
                <Input
                  value={headerText}
                  onChange={(e) => setHeaderText(e.target.value)}
                  placeholder="Value for the header variable"
                  className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
                />
              </div>
            )}

            {/* Body variable inputs */}
            {slots?.bodyTokens.map((token, i) => {
              const varLabel = token.name ?? token.index;
              return (
                <div key={varLabel} className="space-y-1">
                  <Label className="text-xs text-popover-foreground">{`Body {{${varLabel}}}`}</Label>
                  <Input
                    value={params[i] ?? ""}
                    onChange={(e) => {
                      const next = [...params];
                      next[i] = e.target.value;
                      setParams(next);
                    }}
                    placeholder={`Value for {{${varLabel}}}`}
                    className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
                  />
                </div>
              );
            })}

            {/* Dynamic URL button inputs */}
            {slots?.urlButtonSlots.map((slot) => (
              <div key={`url-${slot.index}`} className="space-y-1">
                <Label className="text-xs text-popover-foreground">
                  {`URL button "${slot.text}" — value for `}{`{{1}}`}
                </Label>
                <Input
                  value={buttonParams[slot.index] ?? ""}
                  onChange={(e) =>
                    setButtonParams((prev) => ({
                      ...prev,
                      [slot.index]: e.target.value,
                    }))
                  }
                  placeholder="URL suffix value"
                  className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
                />
                <p className="text-[10px] text-muted-foreground break-all">
                  Final URL: {slot.url.replace(/\{\{1\}\}/g, buttonParams[slot.index] || "{{1}}")}
                </p>
              </div>
            ))}

            {/* COPY_CODE button inputs */}
            {slots?.copyCodeSlots.map((slot) => (
              <div key={`copy-${slot.index}`} className="space-y-1">
                <Label className="text-xs text-popover-foreground">
                  {`Copy code button "${slot.text}" — coupon code`}
                </Label>
                <Input
                  value={buttonParams[slot.index] ?? ""}
                  onChange={(e) =>
                    setButtonParams((prev) => ({
                      ...prev,
                      [slot.index]: e.target.value,
                    }))
                  }
                  placeholder={slot.example || "e.g. WELCOME10"}
                  className="border-border bg-muted font-mono text-foreground placeholder:text-muted-foreground"
                />
              </div>
            ))}
          </div>
        )}

        <DialogFooter className="gap-2">
          {selectedNumber && !needsNumberPick && (
            <div className="mr-auto flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <Phone className="h-3 w-3" />
              <span className="truncate max-w-28">{selectedNumber.label}</span>
            </div>
          )}
          {selected ? (
            <>
              <Button
                variant="outline"
                onClick={() => resetSelection(false)}
                className="border-border text-popover-foreground hover:bg-muted"
              >
                <ArrowLeft className="h-4 w-4" />
                Back
              </Button>
              <Button
                disabled={!canConfirm}
                onClick={confirm}
                className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                Send template
              </Button>
            </>
          ) : needsNumberPick ? (
            <Button
              variant="outline"
              onClick={() => handleOpenChange(false)}
              className="border-border text-popover-foreground hover:bg-muted"
            >
              Cancel
            </Button>
          ) : (
            <>
              {whatsappNumbers && whatsappNumbers.length > 1 && (
                <Button
                  variant="outline"
                  onClick={() => setSelectedConfigId(null)}
                  className="border-border text-popover-foreground hover:bg-muted"
                >
                  <ArrowLeft className="h-4 w-4" />
                  Change number
                </Button>
              )}
              <Button
                variant="outline"
                onClick={() => handleOpenChange(false)}
                className="border-border text-popover-foreground hover:bg-muted"
              >
                Cancel
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
