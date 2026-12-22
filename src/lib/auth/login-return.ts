/** Only local inbox paths are valid post-login return destinations. */
export function safeLoginReturnPath(value: string | null): string | null {
  if (!value) return null
  try {
    const base = 'https://prima.local'
    const parsed = new URL(value, base)
    if (parsed.origin !== base || parsed.pathname !== '/inbox') return null
    return `${parsed.pathname}${parsed.search}`
  } catch {
    return null
  }
}
