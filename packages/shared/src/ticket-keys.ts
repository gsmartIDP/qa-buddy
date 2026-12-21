const TICKET_KEY = /\b[A-Z][A-Z0-9]+-\d+\b/g;
/** Standards and encodings that look like ticket keys. */
const NOT_TICKET_PREFIXES = new Set(["UTF", "ISO", "SHA", "ES", "HTTP", "TLS", "RFC", "AES", "MD", "UTC", "GMT", "CVE"]);

/** Ticket keys such as IDV-500 in free text, in order and without repeats. */
export function ticketKeys(text: string): string[] {
  const keys = new Set<string>();
  for (const match of text.matchAll(TICKET_KEY)) {
    const prefix = match[0].slice(0, match[0].lastIndexOf("-"));
    if (!NOT_TICKET_PREFIXES.has(prefix)) keys.add(match[0]);
  }
  return [...keys];
}
