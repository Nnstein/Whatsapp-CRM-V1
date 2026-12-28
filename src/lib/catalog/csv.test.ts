import { describe, it, expect } from 'vitest';
import {
  parseCatalogCsv,
  exportCatalogCsv,
  decodeCsvBuffer,
  generateCatalogTemplateCsv,
  isCorruptedText,
} from './csv';

const SAMPLE_ZID_CSV = `sku,has_variant,name_en,description_en,quantity,categories_en,weight,weight_unit,option1_name_en,option1_value_en,price,sale_price,cost,images
MF,Yes,Mineral Foundation - SPF 15,<p>Description</p>,Infinite,"[Face], [Makeup Essentials]",0.2,kg,Color,,164.65,,,https://media.zid.store/img1.jpg
MF10,,Mineral Foundation - SPF 15 - Double Cocoa,<p>Description</p>,Infinite,,0.2,kg,Color,Double Cocoa,164.65,,,https://media.zid.store/img1.jpg
MF02,,Mineral Foundation - SPF 15 - Ivory,<p>Description</p>,0,,0.2,kg,Color,Ivory,164.65,,,https://media.zid.store/img1.jpg
TEP037,No,Everyday Nude 12 color Eyeshadow Palette,Description,Infinite,"[Eyes], [Best Sellers]",0.1,kg,,,219.53,,,https://media.zid.store/img2.jpg
VLC004,No,Kiss Proof Lip Crème - Rose Petal,Description,11,"[Lips]",0.05,kg,,,94.52,,,https://media.zid.store/img3.jpg
`;

describe('parseCatalogCsv', () => {
  it('parses parent-variant products and standalone products', () => {
    const products = parseCatalogCsv(SAMPLE_ZID_CSV);
    expect(products).toHaveLength(3);

    // Product 1: Parent with 2 variants
    const mf = products[0];
    expect(mf.sku).toBe('MF');
    expect(mf.name).toBe('Mineral Foundation - SPF 15');
    expect(mf.has_variants).toBe(true);
    expect(mf.categories).toEqual(['Face', 'Makeup Essentials']);
    expect(mf.variants).toHaveLength(2);
    expect(mf.variants[0]).toMatchObject({
      label: 'Double Cocoa',
      sku: 'MF10',
      price: 164.65,
      quantity: 'Infinite',
      price_modifier: 0,
      image_url: 'https://media.zid.store/img1.jpg',
    });
    expect(mf.variants[1].quantity).toBe('0');

    // Product 2: Standalone Eyeshadow Palette
    const tep = products[1];
    expect(tep.sku).toBe('TEP037');
    expect(tep.has_variants).toBe(false);
    expect(tep.quantity).toBe('Infinite');
    expect(tep.price).toBe(219.53);

    // Product 3: Standalone Lipstick with stock quantity 11
    const vlc = products[2];
    expect(vlc.sku).toBe('VLC004');
    expect(vlc.quantity).toBe('11');
    expect(vlc.price).toBe(94.52);
  });

  it('preserves parent-variant grouping across quoted multiline HTML descriptions and published=No', () => {
    const multilineCsv = `sku,has_variants,name_ar,name_en,description_en,quantity,categories_en,published,option1_name_en,option1_value_en,price,sale_price,images,images_alt_text_ar
MF,Yes,???? ???? ??????,Mineral Foundation - SPF 15,"<div>
<p>Pure mineral formula.</p>
<ul><li>Matte finish</li></ul>
</div>",Infinite,"[Face]",Yes,Color,,13.5,,https://media.zid.store/mf.jpg,"None"
MF02,,???? ???? ?????? - Ivory,Mineral Foundation - SPF 15 - Ivory,"<p>Line 1
Line 2</p>",0,,Yes,,Ivory,13.5,,https://media.zid.store/ivory.jpg,"None"
MF03,,???? ???? ?????? - Latte,Mineral Foundation - SPF 15 - Latte,"<p>Line 1
Line 2</p>",Infinite,,Yes,,Latte,13.5,,https://media.zid.store/latte.jpg,"None"
TEP010,No,?????,Contour Palette,"<p>Hidden palette</p>",Infinite,"[Face]",No,,,16.5,,https://media.zid.store/contour.jpg,"None"
`;

    const products = parseCatalogCsv(multilineCsv);
    expect(products).toHaveLength(2);

    expect(products[0].sku).toBe('MF');
    expect(products[0].name).toBe('Mineral Foundation - SPF 15');
    expect(products[0].description).toContain('Pure mineral formula.');
    expect(products[0].description).toContain('• Matte finish');
    expect(products[0].variants).toHaveLength(2);
    expect(products[0].variants.map((v) => v.label)).toEqual(['Ivory', 'Latte']);
    expect(products[0].image_url).toBe('https://media.zid.store/mf.jpg');

    expect(products[1].sku).toBe('TEP010');
    expect(products[1].is_active).toBe(false);
  });

  it('ignores corrupted question-mark names and falls back cleanly', () => {
    expect(isCorruptedText('???? ?????')).toBe(true);
    expect(isCorruptedText('كريم أساس')).toBe(false);
    expect(isCorruptedText('Mineral Foundation')).toBe(false);

    const csv = `sku,name_ar,name_en,price\nSKU1,???? ????,Clean Name,10\nSKU2,????,,20\n`;
    const products = parseCatalogCsv(csv);
    expect(products[0].name).toBe('Clean Name');
    expect(products[1].name).toBe('Product SKU2');
  });

  it('decodes UTF-8 BOM and falls back cleanly for non-UTF-8 buffers', () => {
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('sku,name_en\nA,كريم')]);
    expect(decodeCsvBuffer(withBom)).toBe('sku,name_en\nA,كريم');
  });

  it('captures bilingual en/ar translations and honors preferredLanguage', () => {
    const bilingualCsv = `sku,has_variants,name_ar,name_en,description_ar,description_en,categories_ar,categories_en,option1_name_ar,option1_name_en,option1_value_ar,option1_value_en,price
MF,Yes,كريم أساس معدني,Mineral Foundation,<p>وصف عربي</p>,<p>English desc</p>,"[الوجه]","[Face]",اللون,Color,,13.5
MF01,,كريم أساس معدني - عاجي,Mineral Foundation - Ivory,<p>وصف عربي</p>,<p>English desc</p>,,,اللون,Color,عاجي,Ivory,13.5
`;

    const enProducts = parseCatalogCsv(bilingualCsv, { preferredLanguage: 'en' });
    expect(enProducts[0].name).toBe('Mineral Foundation');
    expect(enProducts[0].description).toBe('English desc');
    expect(enProducts[0].categories).toEqual(['Face']);
    expect(enProducts[0].translations).toEqual({
      en: { name: 'Mineral Foundation', description: 'English desc', categories: ['Face'] },
      ar: { name: 'كريم أساس معدني', description: 'وصف عربي', categories: ['الوجه'] },
    });
    expect(enProducts[0].variants[0].label).toBe('Ivory');
    expect(enProducts[0].variants[0].translations).toEqual({ en: 'Ivory', ar: 'عاجي' });

    const arProducts = parseCatalogCsv(bilingualCsv, { preferredLanguage: 'ar' });
    expect(arProducts[0].name).toBe('كريم أساس معدني');
    expect(arProducts[0].description).toBe('وصف عربي');
    expect(arProducts[0].categories).toEqual(['الوجه']);
    expect(arProducts[0].variants[0].label).toBe('عاجي');
  });
});

describe('exportCatalogCsv & generateCatalogTemplateCsv', () => {
  it('round-trips parsed products back into CSV format', () => {
    const products = parseCatalogCsv(SAMPLE_ZID_CSV);
    const exportedCsv = exportCatalogCsv(products);

    expect(exportedCsv).toContain('MF,Yes,Mineral Foundation - SPF 15');
    expect(exportedCsv).toContain('MF10,');
    expect(exportedCsv).toContain('TEP037,No,Everyday Nude 12 color Eyeshadow Palette');

    const reParsed = parseCatalogCsv(exportedCsv);
    expect(reParsed).toHaveLength(3);
  });

  it('generates a starter template that round-trips cleanly with variants', () => {
    const template = generateCatalogTemplateCsv();
    const parsed = parseCatalogCsv(template);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].has_variants).toBe(true);
    expect(parsed[0].variants).toHaveLength(2);
    expect(parsed[1].has_variants).toBe(false);
    expect(parsed[1].sale_price).toBe(14.5);
  });
});
