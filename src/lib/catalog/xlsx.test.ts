import { describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { parseCatalogFile } from './csv';
import { isXlsxBuffer, parseXlsxRows } from './xlsx';

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function colIndexToLetters(idx: number): string {
  let n = idx + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function buildTestXlsx(rows: Array<Array<string | number>>): Uint8Array {
  const sharedStrings: string[] = [];
  const ssMap = new Map<string, number>();

  const getSsIdx = (val: string): number => {
    const existing = ssMap.get(val);
    if (existing !== undefined) return existing;
    const idx = sharedStrings.length;
    sharedStrings.push(val);
    ssMap.set(val, idx);
    return idx;
  };

  const sheetRowsXml = rows
    .map((cells, rIdx) => {
      const cellsXml = cells
        .map((cell, cIdx) => {
          if (cell === '' || cell == null) return '';
          const ref = `${colIndexToLetters(cIdx)}${rIdx + 1}`;
          if (typeof cell === 'number') {
            return `<c r="${ref}"><v>${cell}</v></c>`;
          }
          // Use inline string on one row marker to verify both modes work.
          if (cell.startsWith('INLINE:')) {
            return `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(cell.slice(7))}</t></is></c>`;
          }
          const ssIdx = getSsIdx(cell);
          return `<c r="${ref}" t="s"><v>${ssIdx}</v></c>`;
        })
        .filter(Boolean)
        .join('');
      return `<row r="${rIdx + 1}">${cellsXml}</row>`;
    })
    .join('');

  const sharedStringsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    sharedStrings
      .map((s) =>
        s.includes(' & ')
          ? `<si><r><t xml:space="preserve">${escapeXml(s.split(' & ')[0])}</t></r><r><t xml:space="preserve"> &amp; ${escapeXml(s.split(' & ')[1])}</t></r></si>`
          : `<si><t xml:space="preserve">${escapeXml(s)}</t></si>`,
      )
      .join('') +
    `</sst>`;

  const workbookXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets><sheet name="Products" sheetId="1" r:id="rId1"/></sheets></workbook>`;

  const relsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
    `</Relationships>`;

  const sheetXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<sheetData>${sheetRowsXml}</sheetData></worksheet>`;

  return zipSync({
    'xl/workbook.xml': strToU8(workbookXml),
    'xl/_rels/workbook.xml.rels': strToU8(relsXml),
    'xl/sharedStrings.xml': strToU8(sharedStringsXml),
    'xl/worksheets/sheet1.xml': strToU8(sheetXml),
  });
}

describe('parseXlsxRows & parseCatalogFile (.xlsx)', () => {
  it('detects xlsx magic bytes and extension', () => {
    const bytes = buildTestXlsx([['sku', 'name_en']]);
    expect(isXlsxBuffer(bytes, 'products.xlsx')).toBe(true);
    expect(isXlsxBuffer(bytes, 'renamed.bin')).toBe(true);
    expect(isXlsxBuffer(strToU8('sku,name_en\nA,B'), 'products.csv')).toBe(false);
  });

  it('parses Zid-style XLSX with sparse columns, shared/rich/inline strings, Arabic text, and variants', () => {
    const headers = new Array<string>(28).fill('');
    headers[0] = 'sku';
    headers[2] = 'has_variants';
    headers[3] = 'name_ar';
    headers[4] = 'name_en';
    headers[6] = 'description_en';
    headers[14] = 'quantity';
    headers[16] = 'categories_en';
    headers[20] = 'published';
    headers[21] = 'option1_name_en';
    headers[22] = 'option1_value_en';
    headers[23] = 'price';
    headers[24] = 'sale_price';
    headers[25] = 'images';

    const parentRow: Array<string | number> = new Array(28).fill('');
    parentRow[0] = 'VLC';
    parentRow[2] = 'Yes';
    parentRow[3] = 'بيلا بيير - أحمر شفاه سائل';
    parentRow[4] = 'INLINE:Kiss Proof Lip Crème';
    parentRow[6] = '<p>Rich matte color.</p>\n<ul><li>Long lasting</li></ul>';
    parentRow[14] = 'Infinite';
    parentRow[16] = '[Lips], [Best Sellers]';
    parentRow[20] = 'Yes';
    parentRow[21] = 'Color';
    parentRow[23] = 7.75;
    parentRow[24] = 4.75;
    parentRow[25] = 'https://media.zid.store/parent.jpg';

    const child1: Array<string | number> = new Array(28).fill('');
    child1[0] = 'VLC01';
    child1[4] = 'Kiss Proof Lip Crème - Cobalt Blue';
    child1[14] = 11;
    child1[20] = 'Yes';
    child1[22] = 'Cobalt Blue';
    child1[23] = 7.75;
    child1[24] = 4.75;
    child1[25] = 'https://media.zid.store/cobalt.jpg';

    const child2: Array<string | number> = new Array(28).fill('');
    child2[0] = 'VLC02';
    child2[4] = 'Kiss Proof Lip Crème - Nude';
    child2[14] = 0;
    child2[20] = 'Yes';
    child2[22] = 'Nude';
    child2[23] = 7.75;
    child2[25] = 'https://media.zid.store/nude.jpg';

    const hiddenStandalone: Array<string | number> = new Array(28).fill('');
    hiddenStandalone[0] = 'TEP010';
    hiddenStandalone[2] = 'No';
    hiddenStandalone[4] = 'Contour & Highlight Pro Palette';
    hiddenStandalone[14] = 'Infinite';
    hiddenStandalone[16] = '[Face]';
    hiddenStandalone[20] = 'No';
    hiddenStandalone[23] = 16.5;
    hiddenStandalone[25] = 'https://media.zid.store/contour.jpg';

    const bytes = buildTestXlsx([headers, parentRow, child1, child2, hiddenStandalone]);
    expect(parseXlsxRows(bytes)).toHaveLength(5);

    const products = parseCatalogFile(bytes, 'zid-products.xlsx');
    expect(products).toHaveLength(2);

    const vlc = products[0];
    expect(vlc.sku).toBe('VLC');
    expect(vlc.name).toBe('Kiss Proof Lip Crème');
    expect(vlc.has_variants).toBe(true);
    expect(vlc.is_active).toBe(true);
    expect(vlc.price).toBe(7.75);
    expect(vlc.sale_price).toBe(4.75);
    expect(vlc.description).toContain('Rich matte color.');
    expect(vlc.description).toContain('• Long lasting');
    expect(vlc.categories).toEqual(['Lips', 'Best Sellers']);
    expect(vlc.image_url).toBe('https://media.zid.store/parent.jpg');
    expect(vlc.variants).toHaveLength(2);
    expect(vlc.variants[0]).toMatchObject({
      label: 'Cobalt Blue',
      sku: 'VLC01',
      price: 7.75,
      sale_price: 4.75,
      quantity: '11',
      image_url: 'https://media.zid.store/cobalt.jpg',
    });
    expect(vlc.variants[1]).toMatchObject({
      label: 'Nude',
      sku: 'VLC02',
      quantity: '0',
      image_url: 'https://media.zid.store/nude.jpg',
    });

    const contour = products[1];
    expect(contour.sku).toBe('TEP010');
    expect(contour.name).toBe('Contour & Highlight Pro Palette');
    expect(contour.has_variants).toBe(false);
    expect(contour.is_active).toBe(false);
  });
});
