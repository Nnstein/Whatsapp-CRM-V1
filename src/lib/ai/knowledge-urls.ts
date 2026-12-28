export const MAX_BATCH_IMPORT_URLS = 20

/**
 * Split raw textarea input (newlines, commas, or whitespace) into unique,
 * trimmed URL candidates, capped at MAX_BATCH_IMPORT_URLS.
 */
export function parseImportUrls(raw: string): {
  urls: string[]
  truncated: boolean
} {
  const parts = raw
    .split(/[\r\n,\s]+/)
    .map((part) => part.trim())
    .filter(Boolean)

  const seen = new Set<string>()
  const unique: string[] = []
  let truncated = false

  for (const part of parts) {
    const key = part.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    if (unique.length >= MAX_BATCH_IMPORT_URLS) {
      truncated = true
      break
    }
    unique.push(part)
  }

  return { urls: unique, truncated }
}
