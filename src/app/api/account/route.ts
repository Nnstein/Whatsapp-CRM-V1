// ============================================================
// /api/account
//
//   GET   — current caller's account + role. Any member.
//   PATCH — rename / brand the account.          Admin+.
//
// Why both verbs share a route file
//   They speak about the same singular resource (the caller's
//   account) and reuse the same `requireRole` plumbing. Splitting
//   them across files would duplicate the `account_id` lookup
//   without buying anything.
// ============================================================

import { NextResponse } from "next/server";

import {
  requireRole,
  getCurrentAccount,
  toErrorResponse,
} from "@/lib/auth/account";
import {
  DEFAULT_CATALOG_LANGUAGE,
  isMissingColumnError,
  isValidLanguageCode,
  normalizeLanguageCode,
} from "@/lib/catalog/i18n";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";

export async function GET() {
  try {
    const ctx = await getCurrentAccount();

    const { data, error } = await ctx.supabase
      .from("accounts")
      .select("id, name, logo_url, payment_instructions, default_language")
      .eq("id", ctx.accountId)
      .maybeSingle();

    if (isMissingColumnError(error, "default_language")) {
      const { data: fallback } = await ctx.supabase
        .from("accounts")
        .select("id, name, logo_url, payment_instructions")
        .eq("id", ctx.accountId)
        .maybeSingle();
      return NextResponse.json({
        account: {
          ...(fallback ?? ctx.account),
          default_language: DEFAULT_CATALOG_LANGUAGE,
        },
        role: ctx.role,
      });
    }

    if (error || !data) {
      return NextResponse.json({
        account: {
          ...ctx.account,
          default_language: DEFAULT_CATALOG_LANGUAGE,
        },
        role: ctx.role,
      });
    }

    return NextResponse.json({
      account: {
        ...data,
        default_language: normalizeLanguageCode(
          (data as { default_language?: string | null }).default_language,
        ),
      },
      role: ctx.role,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

const MAX_NAME_LEN = 80;

export async function PATCH(request: Request) {
  try {
    const ctx = await requireRole("admin");

    // Per-user limit on admin-class mutations. Bounds accidental
    // abuse (script run in a loop) and a compromised admin session
    // spamming renames / logo changes. Each admin endpoint keys its
    // own bucket so one route doesn't starve another.
    const limit = checkRateLimit(
      `admin:branding:${ctx.userId}`,
      RATE_LIMITS.adminAction,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as
      | {
          name?: unknown;
          logo_url?: unknown;
          payment_instructions?: unknown;
          default_language?: unknown;
        }
      | null;
    const rawName = body?.name;
    const rawLogoUrl = body?.logo_url;
    const rawPaymentInstructions = body?.payment_instructions;
    const rawDefaultLanguage = body?.default_language;

    if (rawName !== undefined && typeof rawName !== "string") {
      return NextResponse.json(
        { error: "'name' must be a string" },
        { status: 400 },
      );
    }
    if (rawLogoUrl !== undefined && rawLogoUrl !== null && typeof rawLogoUrl !== "string") {
      return NextResponse.json(
        { error: "'logo_url' must be a string or null" },
        { status: 400 },
      );
    }
    if (rawPaymentInstructions !== undefined && rawPaymentInstructions !== null && typeof rawPaymentInstructions !== "string") {
      return NextResponse.json(
        { error: "'payment_instructions' must be a string or null" },
        { status: 400 },
      );
    }
    if (rawDefaultLanguage !== undefined && !isValidLanguageCode(rawDefaultLanguage)) {
      return NextResponse.json(
        { error: "'default_language' must be a valid language code (e.g. 'en', 'ar')" },
        { status: 400 },
      );
    }

    const name = rawName?.trim() ?? "";
    const logoUrl = rawLogoUrl === undefined ? undefined : (rawLogoUrl as string | null);
    const paymentInstructions = rawPaymentInstructions === undefined ? undefined : (rawPaymentInstructions as string | null);
    const defaultLanguage =
      rawDefaultLanguage === undefined ? undefined : normalizeLanguageCode(rawDefaultLanguage);

    if (rawName !== undefined) {
      if (name.length === 0) {
        return NextResponse.json(
          { error: "Account name cannot be empty" },
          { status: 400 },
        );
      }
      if (name.length > MAX_NAME_LEN) {
        return NextResponse.json(
          { error: `Account name must be ${MAX_NAME_LEN} characters or fewer` },
          { status: 400 },
        );
      }
    }

    if (logoUrl !== undefined && logoUrl !== null && logoUrl.length > 2048) {
      return NextResponse.json(
        { error: "logo_url must be 2048 characters or fewer" },
        { status: 400 },
      );
    }

    if (
      rawName === undefined &&
      logoUrl === undefined &&
      paymentInstructions === undefined &&
      defaultLanguage === undefined
    ) {
      return NextResponse.json(
        { error: "Provide 'name', 'logo_url', 'payment_instructions', or 'default_language'" },
        { status: 400 },
      );
    }

    // RLS allows this UPDATE because accounts_update requires
    // `is_account_member(id, 'admin')`, and requireRole already
    // guaranteed the caller is admin+.
    const update: Record<string, unknown> = {};
    if (rawName !== undefined) update.name = name;
    if (logoUrl !== undefined) update.logo_url = logoUrl;
    if (paymentInstructions !== undefined) update.payment_instructions = paymentInstructions;
    if (defaultLanguage !== undefined) update.default_language = defaultLanguage;

    let { data, error } = await ctx.supabase
      .from("accounts")
      .update(update)
      .eq("id", ctx.accountId)
      .select("id, name, logo_url, payment_instructions, default_language")
      .single();

    if (isMissingColumnError(error, "default_language")) {
      if (defaultLanguage !== undefined) {
        return NextResponse.json(
          { error: "Run migration 055_multilingual_catalog.sql to enable workspace language persistence" },
          { status: 400 },
        );
      }
      const fallback = await ctx.supabase
        .from("accounts")
        .update(update)
        .eq("id", ctx.accountId)
        .select("id, name, logo_url, payment_instructions")
        .single();
      data = fallback.data
        ? { ...fallback.data, default_language: DEFAULT_CATALOG_LANGUAGE }
        : null;
      error = fallback.error;
    }

    if (error) {
      console.error("[PATCH /api/account] update error:", error);
      return NextResponse.json(
        { error: "Failed to update account" },
        { status: 500 },
      );
    }

    return NextResponse.json({ account: data });
  } catch (err) {
    return toErrorResponse(err);
  }
}
