/**
 * Redacts connection URLs, bearer headers, JWT-like tokens, and sensitive key/value
 * pairs before writing diagnostic strings to structured logs.
 */
export function sanitizeLogText(value: string, maxLen = 300): string {
  return value
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgresql://[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[JWT_REDACTED]')
    .replace(/(password|secret|token|private_key|api[_-]?key)\s*[:=]\s*[^\s&'"]+/gi, '$1=[REDACTED]')
    .slice(0, maxLen);
}
