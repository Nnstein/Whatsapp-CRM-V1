/**
 * Prima CRM brand constants.
 *
 * Single source of truth for the app name, tagline, and monogram so
 * refactoring never requires a grep-and-replace across every page.
 */

export const BRAND = {
  /** Full product name — shown in sidebar, login page, <title> tags. */
  name: "Prima CRM",

  /** One-liner that appears on the login panel and marketing surfaces. */
  tagline: "WhatsApp-native CRM for modern sales & support teams.",

  /**
   * The single letter used for the monogram tile.
   * Always derived from `name[0]` — pulled out so the BrandMark
   * component doesn't re-compute it on every render.
   */
  monogram: "P",
} as const;
