/**
 * Catalog CSV / XLSX Parser & Exporter Utility
 *
 * Fully compatible with Zid's 78-column product export (.xlsx and .csv),
 * as well as Prima's compact starter template.
 */

import { isXlsxBuffer, parseXlsxRows } from './xlsx';
import {
  cleanHtmlDescription,
  isCorruptedText,
  normalizeLanguageCode,
  type ProductTranslations,
  type VariantTranslations,
} from './i18n';

export { cleanHtmlDescription, isCorruptedText };

export interface CatalogVariant {
  label: string;
  sku?: string;
  price?: number;
  sale_price?: number | null;
  quantity?: string;
  image_url?: string | null;
  price_modifier?: number;
  option_name?: string;
  translations?: VariantTranslations;
}

export interface ParsedCsvProduct {
  sku: string | null;
  name: string;
  description: string | null;
  price: number;
  sale_price?: number | null;
  cost?: number | null;
  currency?: string;
  quantity: string;
  categories: string[];
  image_url: string | null;
  images: string[];
  weight: number;
  weight_unit: string;
  has_variants: boolean;
  option_name?: string;
  variants: CatalogVariant[];
  tags: string[];
  is_active?: boolean;
  translations?: ProductTranslations;
}

/**
 * Decode raw CSV bytes with BOM detection and Windows-1256 (Arabic Excel) fallback.
 */
export function decodeCsvBuffer(bytes: Uint8Array): string {
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder('windows-1256').decode(bytes);
    } catch {
      try {
        return new TextDecoder('windows-1252').decode(bytes);
      } catch {
        return new TextDecoder('utf-8').decode(bytes);
      }
    }
  }
}

/** Auto-detect CSV delimiter from the first line outside quotes. */
function detectDelimiter(text: string): string {
  const counts: Record<string, number> = { ',': 0, ';': 0, '\t': 0 };
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      if (inQuotes && text[i + 1] === '"') {
        i++;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (!inQuotes) {
      if (ch === '\n' || ch === '\r') break;
      if (ch in counts) counts[ch]++;
    }
  }

  if (counts[';'] > counts[','] && counts[';'] >= counts['\t']) return ';';
  if (counts['\t'] > counts[','] && counts['\t'] > counts[';']) return '\t';
  return ',';
}

/**
 * Full RFC-4180 CSV parser that handles quoted multiline cells (like Zid HTML
 * descriptions), escaped quotes (""), BOMs, CRLF/LF, and custom delimiters.
 */
export function parseCsvRows(csvContent: string): string[][] {
  const text = csvContent.replace(/^\uFEFF/, '');
  if (!text.trim()) return [];

  const delimiter = detectDelimiter(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(field.trim());
      field = '';
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
    } else if (ch === '\n') {
      row.push(field.trim());
      field = '';
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }

  // Flush final cell / row.
  row.push(field.trim());
  if (row.some((c) => c.length > 0)) rows.push(row);

  return rows;
}

/** Parses categories string e.g. "[Face], [Makeup Essentials]" -> ["Face", "Makeup Essentials"] */
function parseCategories(raw: string): string[] {
  if (!raw) return [];
  const matches = raw.match(/\[(.*?)\]/g);
  if (matches && matches.length > 0) {
    return matches
      .map((m) => m.replace(/^\[|\]$/g, '').trim())
      .filter((s) => Boolean(s) && !isCorruptedText(s));
  }
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => Boolean(s) && !isCorruptedText(s));
}

function parseTags(raw: string): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => Boolean(s) && !isCorruptedText(s));
}

/** Parses images string e.g. "https://url1, https://url2" or single URL */
function parseImages(raw: string): string[] {
  if (!raw || raw.toLowerCase() === 'none') return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.startsWith('http://') || s.startsWith('https://'));
}

function normalizeHeader(h: string): string {
  return h
    .replace(/^\uFEFF/, '')
    .trim()
    .toLowerCase()
    .replace(/["']/g, '')
    .replace(/[\s-]+/g, '_');
}

function parseOptionalNumber(raw: string): number | null {
  if (!raw) return null;
  const cleaned = raw.replace(/,/g, '').trim();
  if (!cleaned) return null;
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : null;
}

function parsePublished(raw: string): boolean {
  const norm = raw.trim().toLowerCase();
  if (!norm) return true;
  if (['no', 'false', '0', 'hidden', 'draft', 'inactive', 'unpublished'].includes(norm)) {
    return false;
  }
  return true;
}

function uniqueStrings(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const key = item.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

/**
 * Parses a 2D spreadsheet matrix (from CSV or XLSX) into structured product objects.
 * Handles Zid format parent rows (has_variants=Yes) and child variant rows,
 * capturing bilingual (`en` & `ar`) translations when columns exist.
 */
export function parseCatalogRows(
  rows: string[][],
  options?: { preferredLanguage?: string },
): ParsedCsvProduct[] {
  if (rows.length < 2) return [];

  const preferredLang = normalizeLanguageCode(options?.preferredLanguage);
  const preferAr = preferredLang === 'ar';

  const headerIndex = new Map<string, number>();
  rows[0].forEach((rawHeader, idx) => {
    const normalized = normalizeHeader(rawHeader);
    if (normalized && !headerIndex.has(normalized)) {
      headerIndex.set(normalized, idx);
    }
  });

  const getCol = (row: string[], aliases: string[]): string => {
    for (const alias of aliases) {
      const idx = headerIndex.get(alias);
      if (idx !== undefined && row[idx] !== undefined && row[idx] !== '') {
        return row[idx].trim();
      }
    }
    return '';
  };

  const getCleanText = (row: string[], aliases: string[]): string => {
    for (const alias of aliases) {
      const value = getCol(row, [alias]);
      if (value && !isCorruptedText(value)) return value;
    }
    return '';
  };

  const products: ParsedCsvProduct[] = [];
  let currentParent: ParsedCsvProduct | null = null;

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!row || row.length === 0 || row.every((c) => !c)) continue;

    const sku = getCol(row, ['sku']) || null;
    const hasVariantsRaw = getCol(row, ['has_variants', 'has_variant']).toLowerCase();
    const hasVariants = ['yes', 'true', '1'].includes(hasVariantsRaw);
    const isExplicitStandalone = ['no', 'false', '0'].includes(hasVariantsRaw);

    const nameEn = getCleanText(row, ['name_en']);
    const nameAr = getCleanText(row, ['name_ar']);
    const nameGeneric = getCleanText(row, ['name', 'title', 'product_name']);
    const rawName = preferAr
      ? nameAr || nameGeneric || nameEn
      : nameEn || nameGeneric || nameAr;
    const name = rawName || `Product ${sku || i}`;

    const descEn =
      cleanHtmlDescription(getCol(row, ['description_en'])) ??
      cleanHtmlDescription(getCol(row, ['short_description_en']));
    const descAr =
      cleanHtmlDescription(getCol(row, ['description_ar'])) ??
      cleanHtmlDescription(getCol(row, ['short_description_ar']));
    const descGeneric = cleanHtmlDescription(getCol(row, ['description']));
    const description = preferAr
      ? descAr ?? descGeneric ?? descEn ?? null
      : descEn ?? descGeneric ?? descAr ?? null;

    const quantityRaw = getCol(row, ['quantity', 'stock']);
    const quantity = quantityRaw || 'Infinite';

    const price = parseOptionalNumber(getCol(row, ['price'])) ?? 0;
    const salePrice = parseOptionalNumber(getCol(row, ['sale_price']));
    const cost = parseOptionalNumber(getCol(row, ['cost']));

    const catsEn = parseCategories(getCol(row, ['categories_en']));
    const catsAr = parseCategories(getCol(row, ['categories_ar']));
    const catsGeneric = parseCategories(getCol(row, ['categories']));
    const categories = preferAr
      ? catsAr.length > 0
        ? catsAr
        : catsGeneric.length > 0
          ? catsGeneric
          : catsEn
      : catsEn.length > 0
        ? catsEn
        : catsGeneric.length > 0
          ? catsGeneric
          : catsAr;

    const translations: ProductTranslations = {};
    if (nameEn || descEn || catsEn.length > 0) {
      translations.en = {
        ...(nameEn ? { name: nameEn } : {}),
        ...(descEn ? { description: descEn } : {}),
        ...(catsEn.length > 0 ? { categories: catsEn } : {}),
      };
    }
    if (nameAr || descAr || catsAr.length > 0) {
      translations.ar = {
        ...(nameAr ? { name: nameAr } : {}),
        ...(descAr ? { description: descAr } : {}),
        ...(catsAr.length > 0 ? { categories: catsAr } : {}),
      };
    }
    const hasTranslations = Object.keys(translations).length > 0;

    const keywordsRaw = getCol(row, ['keywords', 'tags']);
    const tags = uniqueStrings([...categories, ...parseTags(keywordsRaw)]);

    const weight = parseOptionalNumber(getCol(row, ['weight'])) ?? 0;
    const weightUnit = getCol(row, ['weight_unit']) || 'kg';

    const imagesRaw = getCol(row, ['images', 'image_url', 'image']);
    const images = parseImages(imagesRaw);
    const mainImageUrl = images.length > 0 ? images[0] : null;

    const isActive = parsePublished(
      getCol(row, ['published', 'is_active', 'active', 'status']),
    );

    const pickOptionText = (enKey: string, genericKey: string, arKey: string) =>
      preferAr
        ? getCleanText(row, [arKey, genericKey, enKey])
        : getCleanText(row, [enKey, genericKey, arKey]);

    const optionNames = [
      pickOptionText('option1_name_en', 'option1_name', 'option1_name_ar'),
      pickOptionText('option2_name_en', 'option2_name', 'option2_name_ar'),
      pickOptionText('option3_name_en', 'option3_name', 'option3_name_ar'),
    ].filter(Boolean);
    const optionName = optionNames.join(' / ') || undefined;

    const optionValuesEn = [
      getCleanText(row, ['option1_value_en']),
      getCleanText(row, ['option2_value_en']),
      getCleanText(row, ['option3_value_en']),
    ].filter(Boolean);
    const optionValuesAr = [
      getCleanText(row, ['option1_value_ar']),
      getCleanText(row, ['option2_value_ar']),
      getCleanText(row, ['option3_value_ar']),
    ].filter(Boolean);
    const optionValuesGeneric = [
      getCleanText(row, ['option1_value']),
      getCleanText(row, ['option2_value']),
      getCleanText(row, ['option3_value']),
    ].filter(Boolean);

    const combinedVariantEn = optionValuesEn.join(' / ');
    const combinedVariantAr = optionValuesAr.join(' / ');
    const combinedVariantGeneric = optionValuesGeneric.join(' / ');
    const combinedVariantValue = preferAr
      ? combinedVariantAr || combinedVariantGeneric || combinedVariantEn
      : combinedVariantEn || combinedVariantGeneric || combinedVariantAr;

    const variantTranslations: VariantTranslations = {};
    if (combinedVariantEn) variantTranslations.en = combinedVariantEn;
    if (combinedVariantAr) variantTranslations.ar = combinedVariantAr;
    const hasVariantTranslations = Object.keys(variantTranslations).length > 0;

    // Case 1: Parent Product Row (has_variants = Yes)
    if (hasVariants) {
      currentParent = {
        sku,
        name,
        description,
        price,
        sale_price: salePrice,
        cost,
        quantity,
        categories,
        image_url: mainImageUrl,
        images,
        weight,
        weight_unit: weightUnit,
        has_variants: true,
        option_name: optionName,
        variants: [],
        tags,
        is_active: isActive,
        ...(hasTranslations ? { translations } : {}),
      };
      products.push(currentParent);
      continue;
    }

    // Case 2: Child Variant Row belonging to active parent
    if (
      currentParent &&
      !isExplicitStandalone &&
      (hasVariantsRaw === '' || Boolean(combinedVariantValue))
    ) {
      let strippedName = '';
      if (rawName && rawName !== currentParent.name) {
        if (rawName.startsWith(currentParent.name)) {
          strippedName = rawName
            .slice(currentParent.name.length)
            .replace(/^\s*[-–—:|]\s*/, '')
            .trim();
        } else {
          strippedName = rawName;
        }
      }

      const variantLabel =
        combinedVariantValue || strippedName || sku || `Variant ${currentParent.variants.length + 1}`;
      const effectivePrice = price > 0 ? price : currentParent.price;

      currentParent.variants.push({
        label: variantLabel,
        sku: sku || undefined,
        price: effectivePrice,
        sale_price: salePrice ?? currentParent.sale_price ?? null,
        quantity,
        image_url: mainImageUrl,
        price_modifier: effectivePrice - currentParent.price,
        ...(currentParent.option_name ? { option_name: currentParent.option_name } : {}),
        ...(hasVariantTranslations ? { translations: variantTranslations } : {}),
      });

      // Only backfill the parent cover image if the parent itself had none.
      if (!currentParent.image_url && mainImageUrl) {
        currentParent.image_url = mainImageUrl;
        if (!currentParent.images.includes(mainImageUrl)) {
          currentParent.images.push(mainImageUrl);
        }
      }
      continue;
    }

    // Case 3: Standalone Product (has_variants = No or no active parent)
    currentParent = null;
    products.push({
      sku,
      name,
      description,
      price,
      sale_price: salePrice,
      cost,
      quantity,
      categories,
      image_url: mainImageUrl,
      images,
      weight,
      weight_unit: weightUnit,
      has_variants: false,
      option_name: optionName,
      variants: combinedVariantValue
        ? [
            {
              label: combinedVariantValue,
              sku: sku || undefined,
              price,
              sale_price: salePrice,
              quantity,
              image_url: mainImageUrl,
              price_modifier: 0,
              ...(optionName ? { option_name: optionName } : {}),
              ...(hasVariantTranslations ? { translations: variantTranslations } : {}),
            },
          ]
        : [],
      tags,
      is_active: isActive,
      ...(hasTranslations ? { translations } : {}),
    });
  }

  return products;
}

/**
 * Parses raw CSV content into structured product objects.
 */
export function parseCatalogCsv(
  csvContent: string,
  options?: { preferredLanguage?: string },
): ParsedCsvProduct[] {
  return parseCatalogRows(parseCsvRows(csvContent), options);
}

/**
 * Parses either an `.xlsx` workbook or a `.csv` file (with encoding fallback)
 * into structured product objects.
 */
export function parseCatalogFile(
  bytes: Uint8Array,
  filename?: string,
  options?: { preferredLanguage?: string },
): ParsedCsvProduct[] {
  if (isXlsxBuffer(bytes, filename)) {
    return parseCatalogRows(parseXlsxRows(bytes), options);
  }
  return parseCatalogCsv(decodeCsvBuffer(bytes), options);
}

function escapeCsvCell(value: string | number | null | undefined): string {
  if (value == null) return '';
  const clean = String(value).replace(/"/g, '""');
  return clean.includes(',') || clean.includes('"') || clean.includes('\n') || clean.includes('\r')
    ? `"${clean}"`
    : clean;
}

/**
 * Serializes catalog products into Zid-compatible CSV text format.
 */
export function exportCatalogCsv(products: ParsedCsvProduct[]): string {
  const headers = [
    'sku',
    'has_variants',
    'name_en',
    'description_en',
    'quantity',
    'categories_en',
    'weight',
    'weight_unit',
    'published',
    'option1_name_en',
    'option1_value_en',
    'price',
    'sale_price',
    'cost',
    'images',
  ];

  const lines: string[] = [headers.join(',')];

  for (const p of products) {
    const formattedCategories =
      p.categories && p.categories.length > 0
        ? p.categories.map((c) => `[${c}]`).join(', ')
        : '';
    const formattedImages =
      p.images && p.images.length > 0 ? p.images.join(', ') : p.image_url || '';
    const published = p.is_active === false ? 'No' : 'Yes';
    const hasVariants = Boolean(p.has_variants || p.variants.length > 0);
    const parentOptionName =
      p.option_name || p.variants.find((v) => v.option_name)?.option_name || 'Color';

    if (hasVariants && p.variants.length > 0) {
      // Parent row
      lines.push(
        [
          escapeCsvCell(p.sku),
          'Yes',
          escapeCsvCell(p.name),
          escapeCsvCell(p.description),
          escapeCsvCell(p.quantity),
          escapeCsvCell(formattedCategories),
          escapeCsvCell(p.weight),
          escapeCsvCell(p.weight_unit),
          published,
          escapeCsvCell(parentOptionName),
          '',
          escapeCsvCell(p.price),
          escapeCsvCell(p.sale_price),
          escapeCsvCell(p.cost),
          escapeCsvCell(formattedImages),
        ].join(','),
      );

      // Child variant rows
      for (const v of p.variants) {
        const variantImage = v.image_url || formattedImages;
        const variantPrice =
          v.price != null ? v.price : p.price + (v.price_modifier ?? 0);
        lines.push(
          [
            escapeCsvCell(v.sku || p.sku),
            '',
            escapeCsvCell(`${p.name} - ${v.label}`),
            escapeCsvCell(p.description),
            escapeCsvCell(v.quantity || p.quantity),
            '',
            escapeCsvCell(p.weight),
            escapeCsvCell(p.weight_unit),
            published,
            '',
            escapeCsvCell(v.label),
            escapeCsvCell(variantPrice),
            escapeCsvCell(v.sale_price ?? p.sale_price),
            escapeCsvCell(p.cost),
            escapeCsvCell(variantImage),
          ].join(','),
        );
      }
    } else {
      // Standalone row
      lines.push(
        [
          escapeCsvCell(p.sku),
          'No',
          escapeCsvCell(p.name),
          escapeCsvCell(p.description),
          escapeCsvCell(p.quantity),
          escapeCsvCell(formattedCategories),
          escapeCsvCell(p.weight),
          escapeCsvCell(p.weight_unit),
          published,
          '',
          '',
          escapeCsvCell(p.price),
          escapeCsvCell(p.sale_price),
          escapeCsvCell(p.cost),
          escapeCsvCell(formattedImages),
        ].join(','),
      );
    }
  }

  return lines.join('\n');
}

/**
 * Generates a clean Zid-compatible starter CSV showing both a parent product
 * with variants and a standalone product.
 */
export function generateCatalogTemplateCsv(): string {
  return exportCatalogCsv([
    {
      sku: 'MF',
      name: 'Mineral Foundation - SPF 15',
      description: '100% natural mineral foundation with buildable matte coverage.',
      price: 13.5,
      sale_price: null,
      cost: null,
      quantity: 'Infinite',
      categories: ['Face', 'Makeup Essentials'],
      image_url: 'https://example.com/images/mineral-foundation.jpg',
      images: ['https://example.com/images/mineral-foundation.jpg'],
      weight: 0.2,
      weight_unit: 'kg',
      has_variants: true,
      option_name: 'Color',
      is_active: true,
      tags: ['Face', 'Makeup Essentials'],
      variants: [
        {
          label: 'Ivory',
          sku: 'MF01',
          price: 13.5,
          quantity: '15',
          image_url: 'https://example.com/images/mf-ivory.jpg',
          option_name: 'Color',
        },
        {
          label: 'Latte',
          sku: 'MF02',
          price: 13.5,
          quantity: '8',
          image_url: 'https://example.com/images/mf-latte.jpg',
          option_name: 'Color',
        },
      ],
    },
    {
      sku: 'PRIM01',
      name: 'HD Make Up Primer',
      description: 'Silky smoothing primer suitable for all skin types.',
      price: 17.5,
      sale_price: 14.5,
      cost: null,
      quantity: 'Infinite',
      categories: ['Face'],
      image_url: 'https://example.com/images/primer.jpg',
      images: ['https://example.com/images/primer.jpg'],
      weight: 0.15,
      weight_unit: 'kg',
      has_variants: false,
      is_active: true,
      tags: ['Face'],
      variants: [],
    },
  ]);
}
