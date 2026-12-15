import { ImageResponse } from "next/og";
import { BRAND } from "@/lib/brand";

// Favicon generator: renders the Prima CRM "P" monogram tile
// with a cobalt gradient and rounded edges.
// Next.js renders this at build time and auto-injects <link rel="icon"> into <head>.

export const runtime = "edge";
export const size = { width: 32, height: 32 };
export const contentType = "image/png";

export default function Icon() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: "linear-gradient(135deg, #2563eb 0%, #1d4ed8 100%)",
          borderRadius: 8,
          color: "#ffffff",
          fontSize: 20,
          fontWeight: 800,
          fontFamily: "system-ui, -apple-system, sans-serif",
          letterSpacing: "-0.05em",
        }}
      >
        {BRAND.monogram}
      </div>
    ),
    { ...size },
  );
}
