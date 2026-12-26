"use client";

import { useState, useEffect, useCallback } from "react";
import { cn } from "@/lib/utils";
import type { Message, MessageReaction, MessageTemplate } from "@/types";
import {
  Clock,
  Check,
  CheckCheck,
  XCircle,
  FileText,
  MapPin,
  LayoutTemplate,
  ImageOff,
  CornerDownLeft,
  ShoppingCart,
  ExternalLink,
  Phone,
  Copy,
} from "lucide-react";
import { formatMetaMoney } from "@/lib/whatsapp/meta-order";
import { format } from "date-fns";
import { ReplyQuote } from "./reply-quote";
import { MessageReactions } from "./message-reactions";
import { ImageLightbox } from "./image-lightbox";

export type TemplateBubbleMeta = Pick<
  MessageTemplate,
  "name" | "header_type" | "header_content" | "footer_text" | "buttons" | "language"
>;

interface MessageBubbleProps {
  message: Message;
  /** Pre-computed quote info for messages that reply to another. */
  reply?: { authorLabel: string; preview: string } | null;
  reactions?: MessageReaction[];
  currentUserId?: string;
  onToggleReaction?: (emoji: string) => void;
  /** Optional template definition used to render rich headers, footers, and buttons. */
  templateMeta?: TemplateBubbleMeta;
  /** Agent display name when this outgoing message was relayed from WhatsApp. */
  relayAgentName?: string | null;
}

function StatusIcon({ status }: { status: Message["status"] }) {
  switch (status) {
    case "sending":
      return <Clock className="h-3 w-3 text-muted-foreground" />;
    case "sent":
      return <Check className="h-3 w-3 text-muted-foreground" />;
    case "delivered":
      return <CheckCheck className="h-3 w-3 text-muted-foreground" />;
    case "read":
      return <CheckCheck className="h-3 w-3 text-blue-400" />;
    case "failed":
      return <XCircle className="h-3 w-3 text-red-400" />;
    default:
      return null;
  }
}

function MediaUnavailable({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-2 rounded-lg bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
      <ImageOff className="h-4 w-4 shrink-0 text-muted-foreground" />
      <span>{label} unavailable</span>
    </div>
  );
}

function MediaImage({ url, alt }: { url: string; alt: string }) {
  const isProxy = url.startsWith("/api/whatsapp/media/");
  const [src, setSrc] = useState<string | null>(isProxy ? null : url);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(isProxy);

  const loadImage = useCallback(async () => {
    if (!url) return;

    // Proxy URLs need auth fetch to create blob URL
    if (url.startsWith("/api/whatsapp/media/")) {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error("Failed to load media");
        const blob = await res.blob();
        const blobUrl = URL.createObjectURL(blob);
        setSrc(blobUrl);
      } catch {
        setError(true);
      } finally {
        setLoading(false);
      }
    } else {
      setSrc(url);
      setLoading(false);
    }
  }, [url]);

  useEffect(() => {
    if (!isProxy) {
      setSrc(url);
      setLoading(false);
      return;
    }
    loadImage();
    return () => {
      if (src?.startsWith("blob:")) {
        URL.revokeObjectURL(src);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadImage, isProxy, url]);

  if (error) {
    return (
      <div className="flex h-40 w-60 items-center justify-center rounded-lg bg-muted">
        <ImageOff className="h-8 w-8 text-muted-foreground" />
      </div>
    );
  }

  if (loading) {
    return (
      <div className="flex h-40 w-60 items-center justify-center rounded-lg bg-muted">
        <div className="h-5 w-5 animate-spin rounded-full border-2 border-primary border-t-transparent" />
      </div>
    );
  }

  return (
    <ImageLightbox
      src={src ?? ""}
      alt={alt}
      onError={() => setError(true)}
    />
  );
}

function inferTemplateMediaKind(
  mediaUrl: string,
  headerType?: TemplateBubbleMeta["header_type"],
): "image" | "video" | "document" {
  if (headerType === "image" || headerType === "video" || headerType === "document") {
    return headerType;
  }
  const cleanPath = mediaUrl.split(/[?#]/)[0].toLowerCase();
  if (/\.(mp4|3gp|mov|webm)$/.test(cleanPath)) return "video";
  if (/\.(pdf|doc|docx|xls|xlsx|ppt|pptx|txt)$/.test(cleanPath)) return "document";
  return "image";
}

function getDocumentLabel(mediaUrl: string): string {
  try {
    const pathname = new URL(mediaUrl).pathname;
    const base = pathname.split("/").pop();
    return base ? decodeURIComponent(base) : "Document";
  } catch {
    return "Document";
  }
}

function MessageContent({
  message,
  templateMeta,
}: {
  message: Message;
  templateMeta?: TemplateBubbleMeta;
}) {
  switch (message.content_type) {
    case "text":
      return (
        <p className="whitespace-pre-wrap wrap-break-word text-sm">
          {message.content_text}
        </p>
      );

    case "image":
      return (
        <div>
          {message.media_url ? (
            <MediaImage url={message.media_url} alt="Shared image" />
          ) : (
            <MediaUnavailable label="Image" />
          )}
          {message.content_text && (
            <p className="mt-1 whitespace-pre-wrap wrap-break-word text-sm">
              {message.content_text}
            </p>
          )}
        </div>
      );

    case "video":
      return (
        <div>
          {message.media_url ? (
            <video
              src={message.media_url}
              controls
              className="max-h-64 max-w-60 rounded-lg"
            />
          ) : (
            <MediaUnavailable label="Video" />
          )}
          {message.content_text && (
            <p className="mt-1 whitespace-pre-wrap wrap-break-word text-sm">
              {message.content_text}
            </p>
          )}
        </div>
      );

    case "audio":
      return (
        <div>
          {message.media_url ? (
            <audio src={message.media_url} controls className="max-w-60" />
          ) : (
            <MediaUnavailable label="Audio" />
          )}
        </div>
      );

    case "document":
      if (!message.media_url) {
        return <MediaUnavailable label={message.content_text || "Document"} />;
      }
      return (
        <a
          href={message.media_url}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center gap-2 rounded-lg bg-muted/50 px-3 py-2 text-sm hover:bg-muted"
        >
          <FileText className="h-5 w-5 shrink-0 text-muted-foreground" />
          <span className="truncate">
            {message.content_text || "Document"}
          </span>
        </a>
      );

    case "template": {
      const isAgent = message.sender_type === "agent" || message.sender_type === "bot";
      const mediaKind = message.media_url
        ? inferTemplateMediaKind(message.media_url, templateMeta?.header_type)
        : null;
      const showStaticTextHeader =
        templateMeta?.header_type === "text" &&
        Boolean(templateMeta.header_content) &&
        !/\{\{[^}]+\}\}/.test(templateMeta.header_content!);

      return (
        <div className="space-y-1.5">
          <div className="flex items-center gap-1.5">
            <span
              className={cn(
                "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium",
                isAgent
                  ? "bg-primary-foreground/15 text-primary-foreground"
                  : "bg-primary/20 text-primary",
              )}
              title={message.template_name || undefined}
            >
              <LayoutTemplate className="h-3 w-3" />
              Template
            </span>
            {message.template_name && (
              <span
                className={cn(
                  "truncate text-[10px]",
                  isAgent ? "text-primary-foreground/70" : "text-muted-foreground",
                )}
              >
                {message.template_name}
              </span>
            )}
          </div>

          {message.media_url && mediaKind === "image" && (
            <div className="overflow-hidden rounded-lg">
              <MediaImage
                url={message.media_url}
                alt={message.template_name || "Template image"}
              />
            </div>
          )}

          {message.media_url && mediaKind === "video" && (
            <video
              src={message.media_url}
              controls
              className="max-h-64 max-w-60 rounded-lg bg-black"
            />
          )}

          {message.media_url && mediaKind === "document" && (
            <a
              href={message.media_url}
              target="_blank"
              rel="noopener noreferrer"
              className={cn(
                "flex items-center gap-2 rounded-lg px-3 py-2 text-xs font-medium transition-colors",
                isAgent
                  ? "bg-primary-foreground/15 text-primary-foreground hover:bg-primary-foreground/25"
                  : "bg-background/60 text-foreground hover:bg-background",
              )}
            >
              <FileText className="h-4 w-4 shrink-0" />
              <span className="truncate">{getDocumentLabel(message.media_url)}</span>
            </a>
          )}

          {showStaticTextHeader && (
            <p dir="auto" className="text-sm font-semibold">
              {templateMeta!.header_content}
            </p>
          )}

          {message.content_text && (
            <p dir="auto" className="whitespace-pre-wrap wrap-break-word text-sm">
              {message.content_text}
            </p>
          )}

          {templateMeta?.footer_text && (
            <p
              dir="auto"
              className={cn(
                "text-xs italic",
                isAgent ? "text-primary-foreground/75" : "text-muted-foreground",
              )}
            >
              {templateMeta.footer_text}
            </p>
          )}

          {templateMeta?.buttons && templateMeta.buttons.length > 0 && (
            <div
              className={cn(
                "mt-2 divide-y border-t pt-1",
                isAgent
                  ? "divide-primary-foreground/20 border-primary-foreground/20"
                  : "divide-border border-border",
              )}
            >
              {templateMeta.buttons.map((btn, idx) => (
                <div
                  key={`${btn.type}-${idx}`}
                  className={cn(
                    "flex items-center justify-center gap-1.5 py-1.5 text-xs font-medium",
                    isAgent ? "text-primary-foreground/95" : "text-primary",
                  )}
                >
                  {btn.type === "QUICK_REPLY" && <CornerDownLeft className="h-3 w-3 shrink-0" />}
                  {btn.type === "URL" && <ExternalLink className="h-3 w-3 shrink-0" />}
                  {btn.type === "PHONE_NUMBER" && <Phone className="h-3 w-3 shrink-0" />}
                  {btn.type === "COPY_CODE" && <Copy className="h-3 w-3 shrink-0" />}
                  <span className="truncate">{btn.text}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      );
    }

    case "location":
      return (
        <div className="flex items-center gap-2 text-sm">
          <MapPin className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span>{message.content_text || "Location shared"}</span>
        </div>
      );

    case "interactive": {
      // Customer tapped a reply button or list row on a message the bot
      // sent. We show the tapped option's title (already in content_text,
      // set by parseMessageContent in the webhook) with a small affordance
      // so agents reading the inbox can tell at a glance that this is a
      // tap rather than the customer typing the same words.
      return (
        <div className="flex flex-col gap-0.5">
          <span className="inline-flex items-center gap-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            <CornerDownLeft className="h-3 w-3" />
            Button reply
          </span>
          <p className="whitespace-pre-wrap wrap-break-word text-sm">
            {message.content_text || "[Interactive reply]"}
          </p>
        </div>
      );
    }

    case "order": {
      const order = message.order_data;
      if (!order) {
        return (
          <p className="whitespace-pre-wrap wrap-break-word text-sm">
            {message.content_text || "WhatsApp cart"}
          </p>
        );
      }
      const quantity = order.product_items.reduce((sum, item) => sum + item.quantity, 0);
      return (
        <div className="w-64 max-w-full">
          <div className="mb-2 flex items-center gap-2 text-sm font-medium">
            <ShoppingCart className="h-4 w-4 text-primary" />
            <span>WhatsApp cart</span>
            <span className="text-xs text-muted-foreground">
              {quantity} {quantity === 1 ? "item" : "items"}
            </span>
          </div>
          <div className="space-y-2">
            {order.product_items.map((item) => (
              <div key={item.product_retailer_id} className="flex items-start justify-between gap-2.5 text-sm">
                <div className="flex min-w-0 items-start gap-2">
                  {item.image_url && (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={item.image_url}
                      alt={item.product_name}
                      className="h-9 w-9 shrink-0 rounded-md object-cover bg-background/60"
                    />
                  )}
                  <span className="min-w-0 wrap-break-word leading-snug">
                    <span className="font-medium">
                      {item.quantity} × {item.product_name}
                    </span>
                  </span>
                </div>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {formatMetaMoney(item.item_price * item.quantity, item.currency)}
                </span>
              </div>
            ))}
          </div>
          <div className="mt-2 flex items-center justify-between border-t border-border/60 pt-2 text-sm font-medium">
            <span>Estimated total</span>
            <span>{formatMetaMoney(order.total, order.currency)}</span>
          </div>
          {order.text && (
            <p className="mt-2 whitespace-pre-wrap wrap-break-word text-xs text-muted-foreground">
              {order.text}
            </p>
          )}
        </div>
      );
    }

    default:
      return (
        <p className="whitespace-pre-wrap wrap-break-word text-sm">
          {message.content_text || "[Unsupported message type]"}
        </p>
      );
  }
}

export function MessageBubble({
  message,
  reply,
  reactions,
  currentUserId,
  onToggleReaction,
  templateMeta,
  relayAgentName,
}: MessageBubbleProps) {
  const isAgent = message.sender_type === "agent" || message.sender_type === "bot";
  const time = format(new Date(message.created_at), "HH:mm");

  // Row alignment + width cap are owned by <MessageActions> so its hover
  // group matches the bubble's content area, not the full row.
  return (
    <div
      className={cn(
        "flex flex-col",
        isAgent ? "items-end" : "items-start",
      )}
    >
      <div
        className={cn(
          "relative rounded-2xl px-3 py-2",
          isAgent
            ? "rounded-br-md bg-primary text-primary-foreground"
            : "rounded-bl-md bg-muted text-foreground",
        )}
      >
        {reply && (
          <ReplyQuote
            authorLabel={reply.authorLabel}
            preview={reply.preview}
            onPrimary={isAgent}
          />
        )}
        <MessageContent message={message} templateMeta={templateMeta} />
        <div
          className={cn(
            "mt-1 flex items-center gap-1",
            isAgent ? "justify-end" : "justify-start",
          )}
        >
          <span
            className={cn(
              "text-[10px]",
              // Outbound bubbles sit on the primary fill, so the
              // timestamp must read against that (not the neutral
              // foreground) — otherwise it goes low-contrast in light
              // mode. Inbound bubbles use the muted surface.
              isAgent ? "text-primary-foreground/70" : "text-muted-foreground",
            )}
          >
            {time}
          </span>
          {isAgent && <StatusIcon status={message.status} />}
        </div>
      </div>
      {message.relay_session_id && message.sender_type === "agent" && (
        <span className="mt-0.5 text-[10px] text-muted-foreground/75">
          via WhatsApp · {relayAgentName?.trim() || "Agent"}
        </span>
      )}
      {message.status === "failed" && message.error_message && (
        <span className="mt-0.5 max-w-64 text-right text-[10px] text-red-400">
          {message.error_message}
        </span>
      )}
      {reactions && reactions.length > 0 && onToggleReaction && (
        <MessageReactions
          reactions={reactions}
          currentUserId={currentUserId}
          onToggle={onToggleReaction}
        />
      )}
    </div>
  );
}
