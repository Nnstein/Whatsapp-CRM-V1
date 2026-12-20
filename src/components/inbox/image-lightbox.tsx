"use client";

/* Blob/authenticated media URLs cannot use next/image optimization. */
/* eslint-disable @next/next/no-img-element */

import { Download } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";

export function ImageLightbox({
  src,
  alt,
  onError,
}: {
  src: string;
  alt: string;
  onError?: () => void;
}) {
  return (
    <Dialog>
      <DialogTrigger
        aria-label="Open image"
        className="block cursor-zoom-in overflow-hidden rounded-lg text-left"
      >
        <img
          src={src}
          alt={alt}
          className="max-h-64 max-w-60 rounded-lg object-cover"
          onError={onError}
        />
      </DialogTrigger>
      <DialogContent className="w-auto max-w-[92vw] sm:max-w-[92vw]">
        <DialogHeader>
          <DialogTitle>{alt}</DialogTitle>
        </DialogHeader>
        <img
          src={src}
          alt={alt}
          className="max-h-[75vh] max-w-full rounded-lg object-contain"
        />
        <a
          href={src}
          download="whatsapp-image"
          className="inline-flex w-fit items-center gap-2 rounded-md border border-border px-3 py-2 text-sm hover:bg-muted"
        >
          <Download className="h-4 w-4" />
          Download image
        </a>
      </DialogContent>
    </Dialog>
  );
}
