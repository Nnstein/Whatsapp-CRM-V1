import { describe, expect, it } from 'vitest'
import { MAX_BATCH_IMPORT_URLS, parseImportUrls } from './knowledge-urls'

describe('parseImportUrls', () => {
  it('splits newline, comma, and whitespace separated URLs and trims empties', () => {
    const res = parseImportUrls(`
      https://example.com/shipping

      https://example.com/returns, https://example.com/faq
      https://example.com/about
    `)
    expect(res).toEqual({
      urls: [
        'https://example.com/shipping',
        'https://example.com/returns',
        'https://example.com/faq',
        'https://example.com/about',
      ],
      truncated: false,
    })
  })

  it('deduplicates case-insensitively while preserving order', () => {
    const res = parseImportUrls(
      'https://Example.com/faq\nhttps://example.com/faq\nhttps://example.com/returns',
    )
    expect(res).toEqual({
      urls: ['https://Example.com/faq', 'https://example.com/returns'],
      truncated: false,
    })
  })

  it('caps at MAX_BATCH_IMPORT_URLS and flags truncated', () => {
    const many = Array.from(
      { length: MAX_BATCH_IMPORT_URLS + 5 },
      (_, i) => `https://example.com/page-${i + 1}`,
    ).join('\n')
    const res = parseImportUrls(many)
    expect(res.urls).toHaveLength(MAX_BATCH_IMPORT_URLS)
    expect(res.truncated).toBe(true)
  })
})
