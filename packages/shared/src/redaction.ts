const sensitiveValuePatterns = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]+\b/giu,
  // Seller API key plaintext (lbk_<prefix>_<secret>); usage audit records
  // reference keys by identifier only, so key material must never survive
  // redaction into logs or metadata.
  /\blbk_[A-Za-z0-9_-]+\b/gu,
  /\bS[A-Z2-7]{55}\b/gu,
  // Redis connection strings can carry credentials or database tokens; strip
  // the entire URL before any log sink sees it.
  /\brediss?:\/\/[^\s"'<>]+/giu,
  /\b(secret|seed|token|password|api[_-]?key|private[_-]?key|signing[_-]?key)\s*[=:]\s*[^\s,;]+/giu
];

export function redactSensitiveText(value: string) {
  return sensitiveValuePatterns.reduce(
    (sanitized, pattern) => sanitized.replace(pattern, "[redacted]"),
    value
  );
}
