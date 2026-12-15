/**
 * Phone / chat-id normalization.
 *
 * WhatsApp identifiers arrive in several shapes:
 *  - E.164:            "+919876543210"
 *  - bare digits:      "919876543210"
 *  - chat JIDs:        "919876543210@c.us", "919876543210@s.whatsapp.net"
 *  - privacy LID JIDs: "123456789012345@lid"  (NOT a phone number — unresolvable)
 *
 * Everything fails closed: anything that is not a plausible E.164 number
 * returns null instead of a guess.
 */

export const E164_RE = /^\+[1-9]\d{6,14}$/;

function digitsOnly(value: string): string {
  return value.replace(/\D/g, '');
}

/** True when a raw identifier looks like a WhatsApp LID (privacy id, not a phone). */
export function isLidJid(raw: string | null | undefined): boolean {
  if (!raw) return false;
  return raw.trim().toLowerCase().endsWith('@lid');
}

/**
 * Normalize any phone-ish identifier to E.164 ("+919876543210"), or null.
 * LID JIDs and group JIDs ("@g.us") return null.
 */
export function normalizePhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower.endsWith('@lid') || lower.endsWith('@g.us') || lower.endsWith('@broadcast')) return null;

  // Strip a chat-JID suffix if present.
  const withoutSuffix = trimmed.split('@')[0] ?? trimmed;
  const digits = digitsOnly(withoutSuffix);
  if (digits.length < 7 || digits.length > 15) return null;
  if (digits.startsWith('0')) return null;
  const e164 = `+${digits}`;
  return E164_RE.test(e164) ? e164 : null;
}

/** "+919876543210" -> "919876543210@c.us" (WAHA chatId shape). */
export function toChatId(e164: string): string {
  return `${e164.replace('+', '')}@c.us`;
}

/** Mask a WhatsApp LID for logs: "185920879874303@lid" -> "1859•••303@lid". */
export function maskLid(lid: string | null | undefined): string {
  if (!lid) return '(unknown)';
  const digits = lid.replace(/@lid$/i, '').replace(/\D/g, '');
  if (digits.length <= 7) return '•••@lid';
  return `${digits.slice(0, 4)}•••${digits.slice(-3)}@lid`;
}

/** Mask a phone for logs: keep country code + last 2 digits ("+91•••••10"). */
export function maskPhone(e164: string | null | undefined): string {
  if (!e164) return '(unknown)';
  const norm = normalizePhone(e164) ?? e164;
  if (norm.length <= 5) return '•••';
  const country = norm.startsWith('+91') ? '+91' : norm.slice(0, Math.floor(norm.length / 2) - 1);
  return `${country}•••${norm.slice(-2)}`;
}

/** Split a comma-separated env list into normalized E.164 numbers (invalid entries dropped). */
export function parsePhoneList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const n = normalizePhone(part.trim());
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

/** Parse a comma-separated env list, throwing on any invalid entry (fail fast on config typos). */
export function parsePhoneListStrict(raw: string | null | undefined, fieldName: string): string[] {
  if (!raw || !raw.trim()) return [];
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const entry = part.trim();
    if (!entry) continue;
    const n = normalizePhone(entry);
    if (!n) {
      throw new Error(
        `${fieldName} contains an invalid phone number "${entry}". Use E.164 format like +919876543210 (country code + number, no spaces).`,
      );
    }
    if (!out.includes(n)) out.push(n);
  }
  return out;
}
