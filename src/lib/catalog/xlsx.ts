import { strFromU8, unzipSync } from 'fflate';

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04] as const;

export function isXlsxBuffer(bytes: Uint8Array, filename?: string): boolean {
  if (filename && filename.toLowerCase().endsWith('.xlsx')) return true;
  if (bytes.byteLength < 4) return false;
  return (
    bytes[0] === ZIP_MAGIC[0] &&
    bytes[1] === ZIP_MAGIC[1] &&
    bytes[2] === ZIP_MAGIC[2] &&
    bytes[3] === ZIP_MAGIC[3]
  );
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    )
    .replace(/&#x([0-9A-Fa-f]+);/g, (_, hex: string) =>
      String.fromCodePoint(parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec: string) =>
      String.fromCodePoint(parseInt(dec, 10)),
    )
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Extract concatenated text from all `<t>` nodes inside an XML fragment. */
function extractTextNodes(xmlFragment: string): string {
  const parts: string[] = [];
  const tRegex = /<(?:[A-Za-z0-9_]+:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?t>/g;
  let match: RegExpExecArray | null;
  while ((match = tRegex.exec(xmlFragment)) !== null) {
    parts.push(decodeXmlEntities(match[1]));
  }
  return parts.join('');
}

function parseSharedStrings(xml: string): string[] {
  const strings: string[] = [];
  const siRegex = /<(?:[A-Za-z0-9_]+:)?si(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?si>/g;
  let match: RegExpExecArray | null;
  while ((match = siRegex.exec(xml)) !== null) {
    strings.push(extractTextNodes(match[1]));
  }
  return strings;
}

/** Convert Excel column letters (A, Z, AA, BZ) to 0-based index. */
function colLettersToIndex(letters: string): number {
  let index = 0;
  for (let i = 0; i < letters.length; i++) {
    const code = letters.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      index = index * 26 + (code - 64);
    } else if (code >= 97 && code <= 122) {
      index = index * 26 + (code - 96);
    }
  }
  return Math.max(0, index - 1);
}

function parseAttr(attrs: string, name: string): string | null {
  const regex = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
  const match = regex.exec(attrs);
  if (!match) return null;
  return match[1] ?? match[2] ?? '';
}

function normalizeZipPath(target: string): string {
  const cleaned = target.replace(/\\/g, '/').replace(/^\/+/, '');
  if (cleaned.startsWith('xl/')) return cleaned;
  return `xl/${cleaned}`;
}

function findEntryCaseInsensitive(
  entries: Record<string, Uint8Array>,
  targetPath: string,
): Uint8Array | undefined {
  if (entries[targetPath]) return entries[targetPath];
  const lower = targetPath.toLowerCase();
  const key = Object.keys(entries).find((k) => k.toLowerCase() === lower);
  return key ? entries[key] : undefined;
}

function resolveFirstSheetPath(entries: Record<string, Uint8Array>): string | null {
  const workbookBytes = findEntryCaseInsensitive(entries, 'xl/workbook.xml');
  const relsBytes = findEntryCaseInsensitive(entries, 'xl/_rels/workbook.xml.rels');

  if (workbookBytes && relsBytes) {
    const workbookXml = strFromU8(workbookBytes);
    const relsXml = strFromU8(relsBytes);

    const sheetMatch = /<(?:[A-Za-z0-9_]+:)?sheet\b([^>]*?)\/?>/.exec(workbookXml);
    const rId = sheetMatch
      ? parseAttr(sheetMatch[1], 'r:id') ?? parseAttr(sheetMatch[1], 'id')
      : null;

    if (rId) {
      const relRegex = /<(?:[A-Za-z0-9_]+:)?Relationship\b([^>]*?)\/?>/g;
      let relMatch: RegExpExecArray | null;
      while ((relMatch = relRegex.exec(relsXml)) !== null) {
        if (parseAttr(relMatch[1], 'Id') === rId) {
          const target = parseAttr(relMatch[1], 'Target');
          if (target) {
            const candidate = normalizeZipPath(target);
            if (findEntryCaseInsensitive(entries, candidate)) return candidate;
          }
        }
      }
    }
  }

  if (findEntryCaseInsensitive(entries, 'xl/worksheets/sheet1.xml')) {
    return 'xl/worksheets/sheet1.xml';
  }

  const fallback = Object.keys(entries)
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))[0];
  return fallback ?? null;
}

/**
 * Parse the first worksheet of an `.xlsx` workbook into a 2D string array.
 * Handles shared strings, rich text, inline strings, booleans, numbers, and
 * sparse columns (omitted empty cells).
 */
export function parseXlsxRows(bytes: Uint8Array): string[][] {
  const entries = unzipSync(bytes);

  const sharedStringsBytes = findEntryCaseInsensitive(entries, 'xl/sharedStrings.xml');
  const sharedStrings = sharedStringsBytes
    ? parseSharedStrings(strFromU8(sharedStringsBytes))
    : [];

  const sheetPath = resolveFirstSheetPath(entries);
  if (!sheetPath) return [];

  const sheetBytes = findEntryCaseInsensitive(entries, sheetPath);
  if (!sheetBytes) return [];

  const sheetXml = strFromU8(sheetBytes);
  const rows: string[][] = [];

  const rowRegex = /<(?:[A-Za-z0-9_]+:)?row\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?row>/g;
  const cellRegex =
    /<(?:[A-Za-z0-9_]+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?c>)/g;
  const valueRegex = /<(?:[A-Za-z0-9_]+:)?v(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?v>/;

  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRegex.exec(sheetXml)) !== null) {
    const rowBody = rowMatch[1];
    const rowValues: string[] = [];
    let nextCol = 0;

    cellRegex.lastIndex = 0;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellRegex.exec(rowBody)) !== null) {
      const attrs = cellMatch[1] ?? '';
      const body = cellMatch[2] ?? '';

      const ref = parseAttr(attrs, 'r');
      let colIdx = nextCol;
      if (ref) {
        const lettersMatch = /^([A-Za-z]+)/.exec(ref);
        if (lettersMatch) {
          colIdx = colLettersToIndex(lettersMatch[1]);
        }
      }
      nextCol = colIdx + 1;

      while (rowValues.length < colIdx) rowValues.push('');

      const cellType = parseAttr(attrs, 't') ?? '';
      let value = '';

      if (cellType === 'inlineStr') {
        value = extractTextNodes(body);
      } else if (cellType === 's') {
        const vMatch = valueRegex.exec(body);
        const ssIdx = vMatch ? parseInt(vMatch[1].trim(), 10) : NaN;
        value = Number.isFinite(ssIdx) && ssIdx >= 0 ? sharedStrings[ssIdx] ?? '' : '';
      } else if (cellType === 'b') {
        const vMatch = valueRegex.exec(body);
        const rawBool = vMatch ? vMatch[1].trim() : '';
        value = rawBool === '1' || rawBool.toLowerCase() === 'true' ? 'TRUE' : 'FALSE';
      } else if (cellType === 'str') {
        const vMatch = valueRegex.exec(body);
        value = vMatch ? decodeXmlEntities(vMatch[1]) : '';
      } else {
        const vMatch = valueRegex.exec(body);
        value = vMatch ? decodeXmlEntities(vMatch[1]) : '';
      }

      rowValues[colIdx] = value.trim();
    }

    rows.push(rowValues);
  }

  // Trim trailing completely empty rows.
  while (rows.length > 0 && rows[rows.length - 1].every((cell) => !cell)) {
    rows.pop();
  }

  return rows;
}
